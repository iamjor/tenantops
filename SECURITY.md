# Security

## Reporting

Report vulnerabilities privately to the repository owner (GitHub private vulnerability reporting when enabled, otherwise a direct message to the owner). Do not open public issues for vulnerabilities and never include tenant data, credentials, tokens or screenshots with tenant data in a report. Only the latest commit of the default branch is supported.

## Model summary

- Authentication: local accounts (Argon2id, TOTP, hashed single-use recovery codes) and Microsoft Entra ID sign-in. Sessions are server-side, HttpOnly cookies with idle and absolute expiry. See [docs/security-model.md](docs/security-model.md).
- Authorization: server-side workspace capabilities on every API, job, export, event stream, assistant tool and MCP tool. Private tasks and chats are owner-only.
- Tenant changes need an immutable preview, a human approver with MFA and recent strong reauthentication, and a worker re-check before execution.
- Secrets: key-ring envelopes (AES-256-GCM) with a separately mounted key file and versioned rotation. Connector certificates are file references, mounted only into the worker.
- No telemetry. CSP with nonces, no third-party origins, no caching of private responses.

## Known gaps

See [docs/known-limitations.md](docs/known-limitations.md). No penetration test or security certification has been performed. Automated tests and scans do not make the application secure on their own.
