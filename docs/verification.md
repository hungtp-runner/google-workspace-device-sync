# Verification evidence

## Scope

This is a separately maintained portfolio snapshot of a GAS webhook workflow.
Source changes are confined to this repository. Historical tests of predecessor
scripts do not count as live verification of this snapshot.

## Implemented and tested offline

- Explicit category mapping and destructive status allowlist.
- Typed validation before Google API calls.
- Exact serial/type identity and paginated inventory lookup.
- Rejection of ambiguous identities, invalid resource names and malformed API data.
- Error propagation on lookup, CREATE and DELETE failures.
- Google Operation completion versus pending acceptance.
- State-based CREATE/DELETE no-ops, lock contention and lock release.
- Separation of audit/Slack failures from successful mutations.

Run `npm test` to execute the regression suite using mocked Apps Script APIs.
There are no live network calls in this suite. Google JWT signing, OAuth token
exchange, actual Sheets formatting and actual Slack delivery are not integration
tested by these mocks.

## Live integration: pending

This portfolio snapshot has not been deployed. Before recording live evidence:

1. Use a dedicated test Workspace and synthetic device serial.
2. Send an ADD event and check the Operation outcome and inventory readback.
3. Repeat ADD; verify a no-op after the device becomes visible.
4. Send a supported REMOVE status and check that only the exact device disappears.
5. Repeat REMOVE; verify a no-op.
6. Verify audit rows and Slack delivery with secrets and personal data redacted.

Record runtime version, date and sanitized results here after actual execution.
No throughput, uptime, cost reduction, user assignment or production deployment
claim is made by this repository.
