const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../src/device-sync.gs'), 'utf8');
const response = (code, body = {}) => ({
  getResponseCode: () => code,
  getContentText: () => JSON.stringify(body),
});
const device = (overrides = {}) => ({
  name: 'devices/expected', serialNumber: 'SERIAL-001', deviceType: 'WINDOWS', ...overrides,
});
function payload(overrides = {}) {
  return {
    auth: { secret: 'mock-secret' },
    data: { asset_id: 'DEMO-001', serial_number: 'SERIAL-001', device_type: 'Laptop', device_status: 'using', ...overrides },
  };
}
function fixture(options = {}) {
  const properties = { WEBHOOK_SECRET: 'mock-secret', CUSTOMER_ID: 'C_DEMO', ...options.properties };
  const calls = [];
  let releases = 0;
  const context = {
    console: { log() {}, warn() {}, error() {} },
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => properties[key] || '', getProperties: () => properties }) },
    LockService: { getScriptLock: () => ({ tryLock: () => options.locked !== false, releaseLock: () => releases++ }) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: text => ({ setMimeType() { return this; }, getContent: () => text }) },
    Utilities: { getUuid: () => 'mock-id', formatDate: () => '2026-01-01', sleep() {} },
    UrlFetchApp: { fetch: (url, opts) => {
      calls.push({ url, opts });
      if (options.fetch) return options.fetch(url, opts);
      throw new Error('Unexpected API call; real network disabled');
    } },
  };
  vm.createContext(context);
  vm.runInContext(source, context);
  context.getServiceAccountToken = () => ({ token: 'mock-access-token' });
  context.getLogSheet = () => ({});
  context.appendDeviceLog = () => {};
  context.sendSlackEvent = () => {};
  return {
    context, calls, releases: () => releases,
    post: value => JSON.parse(context.doPost({ postData: { contents: JSON.stringify(value) } }).getContent()),
  };
}

for (const [type, expected] of [['Laptop', 'WINDOWS'], ['Macbook JP', 'MAC_OS'], ['Macbook VN', 'MAC_OS'], ['Mac mini', 'MAC_OS']]) {
  test('mapping: ' + type, () => assert.equal(fixture().context.normalizeDeviceType(type), expected));
}
test('unsupported device types have no fallback', () => {
  const { context } = fixture();
  for (const value of [null, 123, '', 'router', 'LINUX']) assert.equal(context.normalizeDeviceType(value), null);
});
for (const [name, value, code] of [
  ['null payload', null, 400],
  ['wrong secret', { ...payload(), auth: { secret: 'wrong' } }, 401],
  ['numeric type', payload({ device_type: 123 }), 400],
  ['numeric serial', payload({ serial_number: 123 }), 400],
  ['missing asset', payload({ asset_id: '' }), 400],
  ['invalid staff email type', payload({ staff_email: {} }), 400],
  ['unknown status', payload({ device_status: 'typo' }), 400],
  ['filter injection', payload({ serial_number: 'a" OR serial:"b' }), 400],
]) {
  test('reject ' + name + ' without API calls', () => {
    const f = fixture();
    const body = f.post(value);
    assert.equal(body.code, code);
    assert.equal(body.retryable, false);
    assert.equal(f.calls.length, 0);
  });
}
test('missing configuration fails closed', () => assert.equal(fixture({ properties: { CUSTOMER_ID: '' } }).post(payload()).code, 500));
test('malformed JSON returns 400', () => {
  const f = fixture();
  const result = f.context.doPost({ postData: { contents: '{' } });
  assert.equal(JSON.parse(result.getContent()).code, 400);
});
test('unsupported category is skipped', () => {
  const f = fixture();
  assert.equal(f.post(payload({ device_type: 'Router' })).result, 'SKIPPED');
  assert.equal(f.calls.length, 0);
});
test('lock contention returns retryable without mutations', () => {
  const f = fixture({ locked: false });
  assert.equal(f.post(payload()).code, 503);
  assert.equal(f.calls.length, 0);
  assert.equal(f.releases(), 0);
});
test('lookup 403 is an error, never absence', () => {
  const f = fixture({ fetch: () => response(403) });
  const body = f.post(payload());
  assert.equal(body.status, 'error');
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].opts.method, 'get');
  assert.equal(f.releases(), 1);
});
test('REMOVE with lookup failure never reports success', () => {
  const f = fixture({ fetch: () => response(503) });
  assert.equal(f.post(payload({ device_status: 'available' })).status, 'error');
  assert.equal(f.calls.length, 1);
});
test('DELETE filters exact serial and device type', () => {
  const f = fixture({ fetch: (_, opts) => opts.method === 'get'
    ? response(200, { devices: [device(), device({ name: 'devices/mac', deviceType: 'MAC_OS' }), device({ name: 'devices/other', serialNumber: 'OTHER' })] })
    : response(200, { done: true, response: {} }) });
  assert.equal(f.post(payload({ device_status: 'available' })).result, 'SUCCESS');
  const deletes = f.calls.filter(c => c.opts.method === 'delete');
  assert.equal(deletes.length, 1);
  assert.match(deletes[0].url, /\/devices\/expected\?/);
});
test('pagination finds matching device on later page', () => {
  const f = fixture({ fetch: url => url.includes('pageToken=next')
    ? response(200, { devices: [device()] })
    : response(200, { devices: [device({ serialNumber: 'OTHER' })], nextPageToken: 'next' }) });
  assert.equal(f.context.findInventoryDevice('SERIAL-001', 'Laptop', 'mock').name, 'devices/expected');
  assert.equal(f.calls.length, 2);
});
test('ambiguous identity prevents DELETE', () => {
  const f = fixture({ fetch: () => response(200, { devices: [device(), device({ name: 'devices/duplicate' })] }) });
  assert.equal(f.post(payload({ device_status: 'retired' })).status, 'error');
  assert.equal(f.calls.length, 1);
});
test('invalid resource name prevents DELETE', () => {
  const f = fixture({ fetch: () => response(200, { devices: [device({ name: 'devices/x?query=bad' })] }) });
  assert.equal(f.post(payload({ device_status: 'retired' })).status, 'error');
  assert.equal(f.calls.length, 1);
});
test('repeated page token fails instead of looping', () => {
  const f = fixture({ fetch: () => response(200, { nextPageToken: 'same' }) });
  assert.throws(() => f.context.findInventoryDevice('SERIAL-001', 'Laptop', 'mock'), /Repeated/);
  assert.equal(f.calls.length, 2);
});
for (const body of [null, [], { error: {} }, { devices: {} }]) {
  test('malformed inventory response fails closed: ' + JSON.stringify(body), () => {
    const f = fixture({ fetch: () => response(200, body) });
    assert.equal(f.post(payload()).status, 'error');
    assert.equal(f.calls.length, 1);
  });
}
test('duplicate CREATE is a no-op', () => {
  const f = fixture({ fetch: () => response(200, { devices: [device()] }) });
  assert.equal(f.post(payload()).result, 'EXISTED');
  assert.equal(f.calls.length, 1);
});
test('missing device DELETE is a no-op', () => {
  const f = fixture({ fetch: () => response(200) });
  assert.equal(f.post(payload({ device_status: 'available' })).result, 'SKIPPED');
  assert.equal(f.calls.length, 1);
});
for (const status of [429, 503, 403, 409]) {
  test('CREATE HTTP ' + status + ' never returns success', () => {
    const f = fixture({ fetch: (_, opts) => response(opts.method === 'get' ? 200 : status) });
    const body = f.post(payload());
    assert.equal(body.status, 'error');
    assert.equal(body.retryable, status === 429 || status >= 500);
  });
}
test('DELETE 503 returns retryable error', () => {
  const f = fixture({ fetch: (_, opts) => opts.method === 'get' ? response(200, { devices: [device()] }) : response(503) });
  assert.equal(f.post(payload({ device_status: 'available' })).retryable, true);
});
test('DELETE race returning 404 is a no-op', () => {
  const f = fixture({ fetch: (_, opts) => opts.method === 'get' ? response(200, { devices: [device()] }) : response(404) });
  assert.equal(f.post(payload({ device_status: 'available' })).result, 'SKIPPED');
});
test('audit failure after CREATE does not cause retry', () => {
  const f = fixture({ fetch: (_, opts) => response(opts.method === 'get' ? 200 : 201, opts.method === 'get' ? {} : { done: true, response: {} }) });
  f.context.appendDeviceLog = () => { throw new Error('Sheets unavailable'); };
  assert.equal(f.post(payload()).status, 'success');
  assert.equal(f.calls.length, 2);
  assert.equal(f.releases(), 1);
});
test('Slack failure after CREATE does not cause retry', () => {
  const f = fixture({ fetch: (_, opts) => response(opts.method === 'get' ? 200 : 201, opts.method === 'get' ? {} : { done: true, response: {} }) });
  f.context.sendSlackEvent = () => { throw new Error('Slack unavailable'); };
  assert.equal(f.post(payload()).status, 'success');
});

test('pending operation is ACCEPTED, never completed SUCCESS', () => {
  const f = fixture({ fetch: (_, opts) => response(200, opts.method === 'get' ? {} : { name: 'operations/mock' }) });
  assert.equal(f.post(payload()).result, 'ACCEPTED');
});
test('operation-level failure is reported despite HTTP 200', () => {
  const f = fixture({ fetch: (_, opts) => response(200, opts.method === 'get' ? {} : { done: true, error: { code: 14 } }) });
  const body = f.post(payload());
  assert.equal(body.status, 'error');
  assert.equal(body.retryable, true);
});
test('malformed successful mutation body does not report success', () => {
  const f = fixture({ fetch: () => response(200) });
  assert.equal(f.post(payload()).status, 'error');
});
