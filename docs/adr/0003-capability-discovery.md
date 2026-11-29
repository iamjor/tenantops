# ADR 0003: Capability discovery with explicit states

Status: accepted (v0.1.0)

## Decision

Every source and write action from `src/server/microsoft/catalog.ts` gets a stored capability state: not_configured, available, missing_consent, insufficient_role_or_scope, not_licensed, unsupported, temporarily_unavailable, stale or unknown.

- Graph sources are probed with a minimal read. Errors are classified using the HTTP status, the Microsoft error code and the application roles present in the access token. A 403 counts as "not licensed" only when the response indicates licensing. An explicit denial with the permission granted is "insufficient role or scope", and anything else is "unknown".
- PowerShell back ends (PnP, Exchange, Security & Compliance) are probed with one minimal read through the script catalog.
- Write actions are checked against the write token's roles and never executed during discovery.
- Checks older than seven days are shown as stale.

Collection failures never become empty or green data. A failed snapshot keeps the previous items and findings, and findings are resolved only from complete snapshots.

Entitlements (E3 variants, Business Premium) are treated as evidence, not proof. SKU service plans are shown per SKU and never summed across SKUs.
