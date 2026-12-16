# Webhook contract

Send JSON to the GAS Web App using POST. The application authenticates
`auth.secret`; the secret must not appear in a URL, log, or public example.
`meta` is optional metadata and is not used for authentication or ordering.

Required nonempty string fields: `data.asset_id`, `data.serial_number`,
`data.device_type`, `data.device_status`. `data.staff_email` is an optional
string used as an asset-tag annotation. Serials are limited to 128 ASCII letters,
digits, periods, underscores or hyphens; other serial formats need a deliberate
contract change. Types and statuses are trimmed and case-insensitive.

## Response interpretation

The script uses GAS ContentService, so application error codes are JSON fields,
not HTTP response status overrides. Inspect both transport results and the body.

```json
{"status":"error","code":502,"retryable":true,"result":"ERROR"}
```

| Body outcome | Meaning | Caller behavior |
| --- | --- | --- |
| success / SUCCESS | Google Operation completed successfully | Do not retry; read back inventory for E2E verification |
| success / ACCEPTED | Operation is still pending | Do not treat as completion; arrange independent reconciliation |
| success / EXISTED | Exact CREATE target already exists | No retry |
| success / SKIPPED | Unsupported category, or DELETE target already absent | No retry |
| error / 400 | Invalid input or unsupported status | Fix input; no retry |
| error / 401 | Shared secret mismatch | Fix credentials; no retry |
| error / 500 | Missing local webhook/customer configuration | Fix configuration; no automatic retry |
| error / 503 | Could not acquire script lock | Bounded retry with backoff |
| error / 502 | Auth, lookup, mutation or Operation error | Inspect `retryable`; investigate persistent errors |

For mutations, HTTP 429/5xx and transient Operation errors are retryable;
permission failures and CREATE conflicts require intervention. Auth and lookup
errors currently use a generic retryable response; the sender must bound retries
and surface repeated failures for investigation. Network errors are also subject
to bounded retries. A reasonable demo policy is at most three retries with
backoff and jitter; no sender/retry scheduler is included in this repository.

After a timeout the mutation may already have happened. Retrying relies on the
next exact-state lookup, not exactly-once delivery. A pending Operation plus a
new event can race across invocations. There is no durable operation tracking.

The shared-secret body contract is specific to this GAS demo. A gateway that
verifies signatures, timestamps and replay protection is a possible extension;
those protections are not implemented here.
