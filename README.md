# Google Workspace Device Sync

Google Apps Script portfolio demonstrating event-driven synchronization of
company-owned device inventory from an asset system to Google Workspace.
The focus is explicit validation, precise device identity, honest error
reporting, and repeatable offline tests.

## Architecture

```mermaid
flowchart LR
  Asset[Asset webhook sender] --> GAS[Apps Script webhook]
  GAS --> Validate[Authenticate and validate]
  Validate --> Lock[Acquire script lock]
  Lock --> Lookup[Paginated inventory lookup]
  Lookup --> Identity{Exact serial and device type}
  Identity --> Mutation[Create or delete when needed]
  Mutation --> Google[Cloud Identity API]
  Mutation --> Audit[Google Sheets audit]
  Mutation --> Notify[Slack daily thread]
```

This standalone GAS portfolio is a separate snapshot with new Git history.
It demonstrates a direct webhook flow. It does not implement an enterprise
n8n/iPortal/worker integration, or claim deployment in that architecture.
All examples use synthetic data; credentials are configured outside Git.

## Behavior

| Asset category | Cloud Identity device type |
| --- | --- |
| Laptop | WINDOWS |
| Macbook JP | MAC_OS |
| Macbook VN | MAC_OS |
| Mac mini | MAC_OS |
| Other | Skipped without a mutation |

- `using` requests creation; `available`, `retired`, and `resign` request deletion.
  These are the demo's explicit status contract, not a universal Asset convention.
- Unknown statuses are rejected, never interpreted as deletion requests.
- Identity requires both exact serial and mapped device type. Lookup scans all
  returned pages and rejects ambiguous matches before changing inventory.
- An existing exact device makes CREATE a no-op; an absent device makes DELETE
  a no-op. A CREATE conflict requires inspection rather than assuming success.
- The script lock serializes requests within this Apps Script project. It does
  not coordinate other deployments or guarantee ordering of delayed events.
- A pending Google Operation returns `ACCEPTED`; only a completed successful
  Operation returns `SUCCESS`. No background polling is implemented.
- Audit/notification failures are logged separately after a mutation. They do
  not cause the caller to retry a completed change.

## Run offline tests

Install Node.js 22 or later, then run:

```bash
npm test
```

No npm dependencies, Google account, credentials, or network are needed. Tests
execute the actual `.gs` source in a Node VM with mocked Apps Script services.
GitHub Actions runs the same suite on pushes and pull requests.

## Test deployment

1. Create a dedicated Apps Script project for a test Workspace.
2. Copy `src/device-sync.gs` into the editor. Use the V8 runtime.
3. Enable Cloud Identity API in the service account's Google Cloud project.
   Configure domain-wide delegation with the OAuth scope
   `https://www.googleapis.com/auth/cloud-identity.devices`, and impersonate a
   test administrator with the required device privileges.
4. Confirm your Workspace edition supports the API; see the official
   [create documentation](https://docs.cloud.google.com/identity/docs/reference/rest/v1/devices/create).
5. Set the properties below through Apps Script Project Settings. Never paste
   live values into source, tests, issues or a committed configuration file.
6. Deploy a test Web App, executing as the owner, accessible to the webhook
   sender. Share its URL and shared secret only with that sender.
7. Send the example payload with your test secret substituted locally. Read the
   JSON body even when HTTP status is 200. Verify the device in the test
   inventory before considering the integration verified.

| Script Property | Purpose |
| --- | --- |
| WEBHOOK_SECRET | Random shared secret, generated outside the script |
| CUSTOMER_ID | Target customer ID, without the `customers/` prefix |
| CLIENT_EMAIL | Service account email |
| PRIVATE_KEY | Service account PEM; literal `\\n` sequences are supported |
| ADMIN_EMAIL | Delegated test administrator |
| LOG_SHEET_ID | Optional audit spreadsheet accessible by the executing owner |
| LOG_SHEET_NAME | Optional; defaults to `DeviceSync-Webhook-Log` |
| SLACK_BOT_TOKEN | Optional Slack bot token with `chat:write` |
| SLACK_CHANNEL_ID | Optional channel where that bot has been invited |

The account's device privileges, OAuth delegation and Workspace edition are
separate requirements. A successful local test does not validate these settings.

## Webhook contract

See [examples/device-event.json](examples/device-event.json) for a sample request
and [docs/webhook-contract.md](docs/webhook-contract.md) for responses and retries.
`staff_email` is appended to an inventory asset tag; it does **not** assign the
device to a Google user or enroll it in device management.

## Verification and limitations

See [docs/verification.md](docs/verification.md). The portfolio changes have
offline regression coverage; this snapshot has not been deployed or verified
against a live Google Workspace.

The demo has no timestamp/replay protection, durable event deduplication, event
ordering, operation polling, automatic reconciliation, queue or DLQ. Treat it
as a bounded example, and assess these needs before any operational deployment.

## Author

Tran Phu Hung · [hungtp-runner](https://github.com/hungtp-runner)
