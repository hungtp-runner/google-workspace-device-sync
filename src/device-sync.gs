/**
 * Portfolio — Real-time Device Sync via Webhook
 *
 * Asset system sends a POST webhook whenever device_status changes.
 * This script validates the request, cross-checks GWS Inventory, then
 * submits ADD or REMOVE requests for the device — no polling, no approval gate.
 *
 * Deploy: Extensions → Apps Script → Deploy → New deployment
 *         Type: Web app | Execute as: Me | Who has access: Anyone
 *         Use a dedicated test Workspace and Apps Script project.
 *
 * Script Properties — required:
 *   CUSTOMER_ID      — explicit test Workspace customer ID
 *   SLACK_CHANNEL_ID — optional notification channel
 *   WEBHOOK_SECRET   — shared secret agreed with Asset team; validated on every request
 *   SLACK_BOT_TOKEN  — Slack Bot Token for notifications
 *   LOG_SHEET_ID     — Google Sheet ID for the event log
 *   PRIVATE_KEY      — Service Account private key (PEM, \\n escaped)
 *   CLIENT_EMAIL     — Service Account email
 *   ADMIN_EMAIL      — Admin email used as JWT subject (SA impersonation)
 *
 * Script Properties — optional (have defaults):
 *   LOG_SHEET_NAME   — defaults to 'DeviceSync-Webhook-Log'
 */
const CONFIG = (() => {
  const props = PropertiesService.getScriptProperties();
  return {
    CUSTOMER_ID:      props.getProperty('CUSTOMER_ID') || '',
    WEBHOOK_SECRET:   props.getProperty('WEBHOOK_SECRET')   || '',
    SLACK_BOT_TOKEN:  props.getProperty('SLACK_BOT_TOKEN')  || '',
    SLACK_CHANNEL_ID: props.getProperty('SLACK_CHANNEL_ID') || '',
    LOG_SHEET_ID:     props.getProperty('LOG_SHEET_ID')     || '',
    LOG_SHEET_NAME:   props.getProperty('LOG_SHEET_NAME')   || 'DeviceSync-Webhook-Log',
    LOG_RETENTION_DAYS: 30,
  };
})();

const ALLOWED_DEVICE_TYPES = ['Laptop', 'Macbook JP', 'Macbook VN', 'Mac mini'];

// ============================================================
// WEB APP ENTRY POINT
// ============================================================

/**
 * Receives webhook POST from Asset system.
 * GAS always responds HTTP 200 — Asset must read JSON body to determine outcome.
 *
 * Response body:
 *   Success  → {"status":"success","code":200,"retryable":false}
 *   Error    → {"status":"error","code":<4xx|5xx>,"retryable":<boolean>}
 */
function doPost(e) {
  if (!CONFIG.WEBHOOK_SECRET || !CONFIG.CUSTOMER_ID) {
    return _respond('error', 500, false);
  }

  let payload;
  try {
    payload = JSON.parse(e.postData.contents);
  } catch (_) {
    return _respond('error', 400, false);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return _respond('error', 400, false);
  }
  if (payload.auth?.secret !== CONFIG.WEBHOOK_SECRET) {
    return _respond('error', 401, false);
  }

  const data = payload.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return _respond('error', 400, false);
  }
  const required = ['serial_number', 'device_type', 'device_status', 'asset_id'];
  if (required.some(key => typeof data[key] !== 'string' || !data[key].trim())) {
    return _respond('error', 400, false);
  }
  if (data.staff_email !== undefined && typeof data.staff_email !== 'string') {
    return _respond('error', 400, false);
  }
  const serial = data.serial_number.trim();
  // Reject filter metacharacters rather than interpolating untrusted syntax.
  if (serial.length > 128 || !/^[A-Za-z0-9._-]+$/.test(serial)) {
    return _respond('error', 400, false);
  }
  const deviceType = data.device_type.trim();
  if (!ALLOWED_DEVICE_TYPES.some(t => t.toLowerCase() === deviceType.toLowerCase())) {
    return _respond('success', 200, false, 'SKIPPED');
  }
  const status = data.device_status.trim().toLowerCase();
  // Explicit destructive-action allowlist. Unknown statuses never delete.
  if (!['using', 'available', 'retired', 'resign'].includes(status)) {
    return _respond('error', 400, false);
  }

  let lock;
  let locked = false;
  try {
    lock = LockService.getScriptLock();
    locked = lock.tryLock(1000);
    if (!locked) return _respond('error', 503, true);

    const auth = getServiceAccountToken();
    if (auth.error) return _respond('error', 502, true);
    const action = status === 'using' ? 'ADD' : 'REMOVE';
    // Lookup errors throw: failure is never confused with an absent device.
    const target = findInventoryDevice(serial, deviceType, auth.token);
    let result;
    if (action === 'ADD') {
      result = target
        ? { status: 'EXISTED', note: 'Exact device already exists' }
        : createDevice(serial, deviceType, data.asset_id.trim(), data.staff_email || '', auth.token);
    } else {
      result = target
        ? deleteInventoryDevice(target.name, auth.token)
        : { status: 'SKIPPED', note: 'Exact device is absent' };
    }

    // Observability failures must not turn a completed mutation into a failed event.
    try {
      const runId = 'SYNC-' + Utilities.getUuid();
      appendDeviceLog(getLogSheet(), runId, serial, deviceType, action, result.status, result.note);
    } catch (_) {
      console.error('Audit log write failed');
    }
    try {
      if (result.status === 'SUCCESS' || result.status === 'ERROR') {
        sendSlackEvent(action, result.status, serial, deviceType, data.asset_id, data.staff_email || '', result.note);
      }
    } catch (_) {
      console.error('Slack notification failed');
    }
    return result.status === 'ERROR'
      ? _respond('error', 502, result.retryable !== false, 'ERROR')
      : _respond('success', 200, false, result.status);
  } catch (_) {
    console.error('Device sync failed; inspect service configuration and API access');
    return _respond('error', 502, true);
  } finally {
    if (locked) lock.releaseLock();
  }
}

function doGet() {
  return ContentService
    .createTextOutput(JSON.stringify({ status: 'error', message: 'POST requests only' }))
    .setMimeType(ContentService.MimeType.JSON);
}

function _respond(status, code, retryable = false, result) {
  const body = { status, code, retryable };
  if (result) body.result = result;
  return ContentService
    .createTextOutput(JSON.stringify(body))
    .setMimeType(ContentService.MimeType.JSON);
}


// ============================================================
// GWS — Device operations
// ============================================================

function createDevice(serialNumber, deviceType, assetId, staffEmail, token) {
  const normalizedType = normalizeDeviceType(deviceType);
  if (!normalizedType) throw new Error('Unsupported device type');
  const assetTag = [assetId, staffEmail].filter(Boolean).join(' ');
  const payload = {
    deviceType:   normalizedType,
    serialNumber: serialNumber,
    assetTag:     assetTag
  };

  const response = UrlFetchApp.fetch(
    `https://cloudidentity.googleapis.com/v1/devices?customer=customers/${CONFIG.CUSTOMER_ID}`, {
    method:      'post',
    contentType: 'application/json',
    headers:     { 'Authorization': 'Bearer ' + token },
    payload:     JSON.stringify(payload),
    muteHttpExceptions: true
  });

  const code = response.getResponseCode();
  if (code === 409) {
    console.log(`  -> Already exists: ${serialNumber}`);
    return { status: 'ERROR', note: 'Create conflict: verify exact inventory identity before retry', retryable: false };
  } else if (code >= 400) {
    const note = 'Create API returned HTTP ' + code;
    console.error(`  -> ${note}`);
    return { status: 'ERROR', note, retryable: code === 429 || code >= 500 };
  }
  return mutationResult(response, 'Create');
}

function findInventoryDevice(serialNumber, deviceType, token) {
  const normalizedType = normalizeDeviceType(deviceType);
  if (!normalizedType || !/^[A-Za-z0-9._-]+$/.test(serialNumber)) {
    throw new Error('Invalid lookup identity');
  }
  const matches = [];
  const seenTokens = new Set();
  let pageToken = '';
  do {
    const url = 'https://cloudidentity.googleapis.com/v1/devices'
      + '?customer=' + encodeURIComponent('customers/' + CONFIG.CUSTOMER_ID)
      + '&view=COMPANY_INVENTORY&pageSize=100'
      + '&filter=' + encodeURIComponent('serial:"' + serialNumber + '"')
      + (pageToken ? '&pageToken=' + encodeURIComponent(pageToken) : '');
    const response = UrlFetchApp.fetch(url, {
      method: 'get',
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) {
      throw new Error('Inventory lookup failed');
    }
    const body = JSON.parse(response.getContentText());
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.error) {
      throw new Error('Invalid inventory response');
    }
    if (body.devices !== undefined && !Array.isArray(body.devices)) {
      throw new Error('Invalid device list');
    }
    (body.devices || []).forEach(device => {
      if (!device || typeof device !== 'object') throw new Error('Invalid device');
      if (device.serialNumber === serialNumber && device.deviceType === normalizedType) {
        if (typeof device.name !== 'string' || !/^devices\/[A-Za-z0-9_-]+$/.test(device.name)) {
          throw new Error('Invalid device resource name');
        }
        matches.push(device);
      }
    });
    if (body.nextPageToken !== undefined && typeof body.nextPageToken !== 'string') {
      throw new Error('Invalid pagination token');
    }
    pageToken = body.nextPageToken || '';
    if (pageToken && seenTokens.has(pageToken)) throw new Error('Repeated pagination token');
    if (pageToken) seenTokens.add(pageToken);
    if (seenTokens.size > 100) throw new Error('Inventory lookup page limit exceeded');
  } while (pageToken);
  if (matches.length > 1) throw new Error('Ambiguous device identity');
  return matches[0] || null;
}

function deleteInventoryDevice(resourceName, token) {
  if (!/^devices\/[A-Za-z0-9_-]+$/.test(resourceName)) {
    throw new Error('Invalid device resource name');
  }
  const response = UrlFetchApp.fetch(
    'https://cloudidentity.googleapis.com/v1/' + resourceName
      + '?customer=' + encodeURIComponent('customers/' + CONFIG.CUSTOMER_ID),
    {
      method: 'delete',
      headers: { Authorization: 'Bearer ' + token },
      muteHttpExceptions: true
    }
  );
  const code = response.getResponseCode();
  if (code === 404) return { status: 'SKIPPED', note: 'Device already absent' };
  if (code >= 200 && code < 300) {
    return mutationResult(response, 'Delete');
  }
  return { status: 'ERROR', note: 'Delete API returned HTTP ' + code, retryable: code === 429 || code >= 500 };
}

// Cloud Identity mutations return an Operation, not necessarily a completed change.
function mutationResult(response, action) {
  const code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    return { status: 'ERROR', note: action + ' API returned HTTP ' + code, retryable: code === 429 || code >= 500 };
  }
  const operation = JSON.parse(response.getContentText());
  if (!operation || typeof operation !== 'object' || Array.isArray(operation) || operation.error) {
    const retryable = [4, 8, 10, 13, 14].includes(operation?.error?.code);
    return { status: 'ERROR', note: action + ' operation failed or response was invalid', retryable };
  }
  if (operation.done === true && operation.response && typeof operation.response === 'object') {
    return { status: 'SUCCESS', note: action + ' operation completed' };
  }
  if (typeof operation.name === 'string' && operation.name && (!('done' in operation) || operation.done === false)) {
    return { status: 'ACCEPTED', note: action + ' operation pending; verify inventory separately' };
  }
  return { status: 'ERROR', note: 'Malformed operation response', retryable: false };
}

function normalizeDeviceType(type) {
  if (typeof type !== 'string') return null;
  const key = type.trim().toLowerCase();
  if (key === 'laptop') return 'WINDOWS';
  if (['macbook jp', 'macbook vn', 'mac mini'].includes(key)) return 'MAC_OS';
  return null;
}


// ============================================================
// AUTH — Service Account JWT
// ============================================================

function getServiceAccountToken() {
  const props       = PropertiesService.getScriptProperties();
  const privateKey  = props.getProperty('PRIVATE_KEY');
  const clientEmail = props.getProperty('CLIENT_EMAIL');
  const adminEmail  = props.getProperty('ADMIN_EMAIL');

  if (!privateKey  || privateKey.trim()  === '') return { error: 'PRIVATE_KEY is missing or empty in Script Properties.'  };
  if (!clientEmail || clientEmail.trim() === '') return { error: 'CLIENT_EMAIL is missing or empty in Script Properties.' };
  if (!adminEmail  || adminEmail.trim()  === '') return { error: 'ADMIN_EMAIL is missing or empty in Script Properties.'  };

  const cleanPrivateKey = privateKey.replace(/\\n/g, '\n');
  const header   = JSON.stringify({ alg: 'RS256', typ: 'JWT' });
  const now      = Math.floor(Date.now() / 1000);
  const claimSet = JSON.stringify({
    iss:   clientEmail,
    sub:   adminEmail,
    scope: 'https://www.googleapis.com/auth/cloud-identity.devices',
    aud:   'https://oauth2.googleapis.com/token',
    exp:   now + 3600,
    iat:   now
  });

  try {
    const encode    = (str) => Utilities.base64EncodeWebSafe(str).replace(/=+$/, '');
    const toSign    = encode(header) + '.' + encode(claimSet);
    const signature = Utilities.computeRsaSha256Signature(toSign, cleanPrivateKey);
    const jwt       = toSign + '.' + encode(signature);

    const response = UrlFetchApp.fetch('https://oauth2.googleapis.com/token', {
      method:  'post',
      payload: { grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt },
      muteHttpExceptions: true
    });

    const resData = JSON.parse(response.getContentText());
    if (resData.access_token) return { token: resData.access_token };

    const errMsg = resData.error || 'token request rejected';
    return { error: `Google rejected the token request: ${errMsg}` };
  } catch (err) {
    return { error: 'Service account authentication failed' };
  }
}


// ============================================================
// SLACK — Daily threaded notifications
//
// Design:
//   - 1 parent message per day: "📋 Company device list sync — dd/MM/yyyy | ➕ ADD: N | 🗑️ REMOVE: M"
//   - Each event → thread reply + update parent count (SUCCESS only)
//   - System errors (SA token) → standalone message via sendSlack()
//
// Script Properties per day (auto-created, never need manual setup):
//   SLACK_TS_yyyyMMdd   → ts of parent message (thread_ts for replies + ts for chat.update)
//   SLACK_ADD_yyyyMMdd  → count of successful ADD operations
//   SLACK_REM_yyyyMMdd  → count of successful REMOVE operations
// ============================================================

function sendSlackEvent(action, result, serial, deviceType, assetId, staffEmail, note) {
  if (!CONFIG.SLACK_BOT_TOKEN || !CONFIG.SLACK_CHANNEL_ID) return;

  const props  = PropertiesService.getScriptProperties();
  const dayKey = Utilities.formatDate(new Date(), 'Asia/Ho_Chi_Minh', 'yyyyMMdd');
  const tsKey  = 'SLACK_TS_'  + dayKey;
  const addKey = 'SLACK_ADD_' + dayKey;
  const remKey = 'SLACK_REM_' + dayKey;

  // Get or create the daily parent message
  let ts = props.getProperty(tsKey);
  if (!ts) {
    const today = Utilities.formatDate(new Date(), 'Asia/Ho_Chi_Minh', 'dd/MM/yyyy');
    const res = _slackCall('chat.postMessage', {
      channel: CONFIG.SLACK_CHANNEL_ID,
      text: `📋 *Company device list sync — ${today}*\n➕ ADD: 0  |  🗑️ REMOVE: 0`
    });
    if (!res || !res.ts) return;
    ts = res.ts;
    props.setProperty(tsKey,  ts);
    props.setProperty(addKey, '0');
    props.setProperty(remKey, '0');
  }

  // Increment count + update parent message (SUCCESS only)
  if (result === 'SUCCESS') {
    const countKey = (action === 'ADD') ? addKey : remKey;
    props.setProperty(countKey, String(parseInt(props.getProperty(countKey) || '0', 10) + 1));

    const addCount = parseInt(props.getProperty(addKey) || '0', 10);
    const remCount = parseInt(props.getProperty(remKey) || '0', 10);
    const today    = Utilities.formatDate(new Date(), 'Asia/Ho_Chi_Minh', 'dd/MM/yyyy');
    _slackCall('chat.update', {
      channel: CONFIG.SLACK_CHANNEL_ID,
      ts,
      text: `📋 *Company device list sync — ${today}*\n➕ ADD: ${addCount}  |  🗑️ REMOVE: ${remCount}`
    });
  }

  // Thread reply
  const time      = Utilities.formatDate(new Date(), 'Asia/Ho_Chi_Minh', 'HH:mm');
  const replyText = (result === 'SUCCESS')
    ? `${action === 'ADD' ? '➕' : '🗑️'} ${action} | ${deviceType} | \`${serial}\`` +
      (staffEmail ? ` | ${staffEmail}` : '') + ` | ${time}`
    : `❌ ${action} FAILED | ${deviceType} | \`${serial}\` | ${time}\n└ ${note}`;

  _slackCall('chat.postMessage', { channel: CONFIG.SLACK_CHANNEL_ID, text: replyText, thread_ts: ts });
}

function sendSlack(text) {
  _slackCall('chat.postMessage', { channel: CONFIG.SLACK_CHANNEL_ID, text });
}

function _slackCall(method, payload) {
  try {
    const response = UrlFetchApp.fetch(`https://slack.com/api/${method}`, {
      method:      'post',
      contentType: 'application/json',
      headers:     { 'Authorization': 'Bearer ' + CONFIG.SLACK_BOT_TOKEN },
      payload:     JSON.stringify(payload),
      muteHttpExceptions: true
    });
    const result = JSON.parse(response.getContentText());
    if (!result.ok) console.error(`Slack ${method} error: ${result.error}`);
    return result;
  } catch (err) {
    console.error('Slack request failed');
    return null;
  }
}


// ============================================================
// LOGGING — one row per webhook event
// ============================================================

function getLogSheet() {
  const ss    = SpreadsheetApp.openById(CONFIG.LOG_SHEET_ID);
  let   sheet = ss.getSheetByName(CONFIG.LOG_SHEET_NAME);
  if (!sheet) sheet = ss.insertSheet(CONFIG.LOG_SHEET_NAME);

  if (sheet.getLastRow() === 0) {
    const headers = ['Timestamp', 'Run ID', 'Serial Number', 'Device Type', 'Action', 'Result', 'Note'];
    sheet.appendRow(headers);
    const hr = sheet.getRange(1, 1, 1, headers.length);
    hr.setFontWeight('bold').setBackground('#283593').setFontColor('#FFFFFF')
      .setHorizontalAlignment('center');
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(1, 160);
    sheet.setColumnWidth(2, 160);
    sheet.setColumnWidth(3, 140);
    sheet.setColumnWidth(4, 110);
    sheet.setColumnWidth(5,  80);
    sheet.setColumnWidth(6,  90);
    sheet.setColumnWidth(7, 320);
  }
  return sheet;
}

function appendDeviceLog(sheet, runId, serial, deviceType, action, result, note = '') {
  const timestamp = Utilities.formatDate(new Date(), 'Asia/Ho_Chi_Minh', 'yyyy-MM-dd HH:mm:ss');
  const safeCell = value => /^[=+@-]/.test(String(value)) ? "'" + value : value;
  sheet.appendRow([timestamp, runId, serial, deviceType, action, result, note].map(safeCell));
  const bg = result === 'ERROR'   ? '#FFEBEE'
           : result === 'SUCCESS' ? '#F1F8E9'
           : result === 'EXISTED' ? '#FFF8E1'
           : '#FAFAFA';
  sheet.getRange(sheet.getLastRow(), 1, 1, 7).setBackground(bg);
}


// ============================================================
// LOG CLEANUP — call via time-based trigger (e.g. daily)
// ============================================================

function deleteOldLogs() {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - CONFIG.LOG_RETENTION_DAYS);
  const ss    = SpreadsheetApp.openById(CONFIG.LOG_SHEET_ID);
  const sheet = ss.getSheetByName(CONFIG.LOG_SHEET_NAME);
  if (!sheet || sheet.getLastRow() <= 1) return;

  const data     = sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues();
  const toDelete = [];
  data.forEach((row, i) => {
    const d = new Date(row[0]);
    if (!isNaN(d) && d < cutoff) toDelete.push(i + 2);
  });

  for (let i = toDelete.length - 1; i >= 0; i--) sheet.deleteRow(toDelete[i]);
  if (toDelete.length > 0) {
    console.log(`[DeviceSync-Log] Deleted ${toDelete.length} rows older than ${CONFIG.LOG_RETENTION_DAYS} days`);
  }
}


// ============================================================
// DEBUG / TEST UTILITIES
// ============================================================


function debugConfig() {
  const props = PropertiesService.getScriptProperties().getProperties();
  console.log('WEBHOOK_SECRET:  ' + (props.WEBHOOK_SECRET   ? '✅ set' : '❌ missing'));
  console.log('SLACK_BOT_TOKEN: ' + (props.SLACK_BOT_TOKEN  ? '✅ set' : '❌ missing'));
  console.log('LOG_SHEET_ID:    ' + (props.LOG_SHEET_ID     ? '✅ set' : '❌ missing'));
  console.log('PRIVATE_KEY:     ' + (props.PRIVATE_KEY      ? '✅ set' : '❌ missing'));
  console.log('CLIENT_EMAIL:    ' + (props.CLIENT_EMAIL     ? '✅ set' : '❌ missing'));
  console.log('ADMIN_EMAIL:     ' + (props.ADMIN_EMAIL      ? '✅ set' : '❌ missing'));
  console.log('LOG_SHEET_NAME:  ' + CONFIG.LOG_SHEET_NAME);
  console.log('SLACK_CHANNEL_ID:' + CONFIG.SLACK_CHANNEL_ID);
}
