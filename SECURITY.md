# Security boundaries

Configure credentials using Apps Script Properties. Anyone with edit access to
the script project can potentially access these properties; restrict editors.
Use a test tenant, separate credentials and narrowly scoped delegated privileges.
No service-account JSON, private keys, live tokens, real staff identities or
internal endpoints belong in Git history or test fixtures.

The body shared secret is not HMAC and has no replay protection. Requests must
travel over HTTPS. Anyone holding the secret can submit supported inventory
changes; this example has no approval gate. Locking is local to a script project
and does not order events by timestamp or provide exactly-once processing.

Do not log raw webhook bodies, bearer tokens or signing material. Optional audit
and Slack entries contain device identifiers and possibly staff email annotations;
restrict access and set retention policies. Spreadsheet cells originating from
events are escaped when they begin with formula-trigger characters.

Reports should use sanitized reproductions and never include credentials or live
personal data. This source snapshot has offline tests, not a production security
assessment. Publication and licensing of any adapted source require appropriate
rights; this repository does not assign a new license to upstream work.
