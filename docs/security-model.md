# Security model

## Identities

| Type  | Credential                             | MFA                                                                                                               | Recovery                                                                                                |
| ----- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Local | Argon2id password (m=19 MiB, t=2, p=1) | TOTP (RFC 6238, SHA-1, 6 digits) with replay rejection; 10 single-use recovery codes stored as Argon2id verifiers | Email link (if SMTP configured) or CLI `reset-link`; single use, 30 minutes, hashed; never disables MFA |
| Entra | Microsoft sign-in (OIDC code + PKCE)   | Managed by Entra. Not assumed from a login. Step-up uses an authentication context (`acrs`)                       | Microsoft (no local password reset)                                                                     |

- Admins must enroll TOTP before they can use the app. Standard users can enroll. Admins can require MFA per account or per workspace.
- The first admin is created only by `bootstrap-admin`, which refuses if any admin exists and prints a single-use link. No default passwords. Nothing resets on restart.
- Public registration does not exist. Invitations always create standard accounts.
- The final active admin cannot be disabled or demoted.

## Sessions

- 256-bit random token in an HttpOnly cookie, Secure and `__Host-` on HTTPS, SameSite=Lax. The server stores only a SHA-256 hash.
- Idle expiry 60 minutes (sliding), absolute 12 hours (configurable). At most 10 concurrent sessions per account; the oldest is removed.
- The session token rotates after MFA completion, enrollment and password change. Password reset, disable, demotion, MFA enrollment or removal, and operator MFA reset end other sessions.
- Strong reauthentication (password + TOTP, or Entra step-up with the configured `acrs`) is valid for 10 minutes and is required for privileged actions: approvals, connection changes, AI settings, MCP tokens, protected targets, account administration.

## Authorization

- Platform roles: admin and standard. Workspace capabilities are listed in `src/server/rbac/capabilities.ts`.
- Admins hold all capabilities for shared tenant data. Private tasks and chats are owner-only regardless of role.
- Every query filters by workspace (and connection). Unknown or foreign IDs return 404.
- Assistant principals get a fixed read, task, scan and preview subset. MCP principals get the intersection of the token's tools and the acting human's current capabilities. Neither can approve.
- Queued jobs re-check requester authority at every execution start. Approvals are revoked when the approver is disabled, demoted or loses the capability.

## Web controls

CSP with per-request nonce (`script-src 'self' 'nonce-...' 'strict-dynamic'`, no third-party origins, `frame-ancestors 'none'`); `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options`, COOP/CORP, Permissions-Policy; `Cache-Control: private, no-store` on pages and APIs; same-origin check (Origin or Sec-Fetch-Site) on all state-changing API calls; JSON body limits; zod schemas; safe error responses with a correlation ID only. Client IP for rate limiting is read only from a configured trusted header (`TRUST_PROXY_IP_HEADER`); login and MFA limits count failures per account and are bounded in PostgreSQL.

Organization logo uploads (docs/branding.md): privileged admin only (MFA plus recent strong reauthentication), same-origin, bounded base64 JSON body; PNG, JPEG or WebP whose MIME type, extension, magic bytes and decoder format agree; no SVG, HTML, GIF or animation; 1 MiB, 2048 px per side and a decoded-pixel limit; decoded by sharp and re-encoded as PNG with metadata stripped; stored in PostgreSQL; audited without bytes. The only public, unauthenticated endpoints added are `/api/branding/{logo,logo-dark,icon}`, which return stored PNG bytes with a fixed content type, `nosniff`, a sandbox CSP and same-origin CORP.

Knowledge center: documentation pages are read only from a fixed manifest (no path from the request), require a signed-in user, and installation and recovery pages are limited to platform administrators in both the page route and `/api/docs/search`. Markdown is rendered to React elements; raw HTML stays text, links are limited to https, in-app paths, anchors and manifest pages, and diagrams come from a parser that rejects Mermaid directives, click handlers, styles and markup.

Assistant memory: one owner in one workspace, off by default; every read and write checks owner, workspace and current `ai.use`, so administrators, other members, guessed ids and revoked members get not found. Assistant proposals are stored as proposed and never used until accepted. Content that looks like a credential is refused, text is encrypted with the key ring, audit events carry ids and sizes only, and retrieved memory is scrubbed by the data policy and framed as untrusted context that cannot change authorization. Deletion stops future use but cannot retract earlier provider disclosures.

Agent runs: fixed tool registry (no HTTP, code, shell, file or administration tools, no approval tool), step, tool call, token, cost and wall-clock limits, and a fresh check of account status, membership and tool capability before every tool call.

Automations: outbound only, to origins in `AUTOMATION_ALLOWED_ORIGINS` (https, public addresses) or `AUTOMATION_PRIVATE_ORIGINS`; the resolved address is checked inside each connection's DNS lookup (DNS rebinding), redirects are refused, TLS is verified, and request paths come only from stored bindings. Connection secrets are write-only key-ring envelopes, management needs a privileged administrator and runs need the privileged `automations.run` with strong reauthentication; scheduled runs recheck the owner's authority at dispatch. Responses without completion evidence are uncertain and never retried. There is no inbound n8n callback; an automation cannot approve or execute tenant changes.

## Secrets and key rotation

- Key ring file (`TENANTOPS_ROOT_KEY_FILE`, mounted secret, mode 0600) holds versioned 32-byte keys. AES-256-GCM envelopes `tok1.<kid>.<iv>.<ct>.<tag>` with associated data binding each value to its row and purpose.
- Encrypted (registry in `src/server/crypto/envelopes.ts`, enforced by a test that compares it with every `*_enc` column): TOTP seeds (enrolled and pending), AI provider API keys, assistant memories, automation connection secrets and OIDC PKCE verifiers. Hashed (one-way): passwords, recovery codes, session, reset, invitation and MCP tokens.
- Rotation (docs/backup-restore.md#key-rotation): web and worker load the key ring once per process, so keys change only with web and worker stopped, in fresh one-shot processes: `generate-key`, `rekey`, `rekey --check --require-quiet`, restart; later `retire-key` removes an old key only if nothing uses it. `rekey` and `retire-key` refuse while other application sessions are connected. `merge-key` restores a missing historical key from a backup ring without replacing newer keys and refuses key-id conflicts. Releases before 29 November 2026 re-encrypted only TOTP seeds and AI provider keys: an old key removed after such a rotation leaves other values unreadable until the key is merged back (`rekey --check` exits 2).
- Connector certificates are file references below `TENANTOPS_SECRET_DIR`, mounted read-only into the worker only. The UI never receives paths or key material.

## Audit

`audit_events` records actor type (user, assistant, mcp, system, cli), action, target, result and redacted detail. The runtime role cannot update or delete audit rows, create or alter tables, or write migration metadata; `check-deployment` and `verify-restore` probe this on a live or restored database (rolled-back transactions). Retention of audit data is not automated in this version.

## Threat summary (v0.1.0)

| Threat                                                 | Mitigation                                                                                                                                                                                                                                                                                  | Residual risk                                                                                        |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Credential stuffing                                    | Argon2id, per-account failure limits, MFA required for admins                                                                                                                                                                                                                               | Standard users without MFA unless required                                                           |
| Session theft                                          | HttpOnly, SameSite, rotation, short idle expiry                                                                                                                                                                                                                                             | XSS mitigated by CSP but not eliminated                                                              |
| CSRF                                                   | Same-origin check plus SameSite                                                                                                                                                                                                                                                             | None known                                                                                           |
| Privilege escalation via AI or MCP                     | Fixed tools, capability intersection, no approval tool, untrusted-data framing                                                                                                                                                                                                              | Prompt injection may still mislead summaries                                                         |
| Destructive cleanup mistakes                           | Preview hash binding, reauth, per-resource reservations and holds, retention gate bound to an evidence digest and re-checked per batch, exact IDs, one trim submission per job, evidence-based remote correlation; live cleanup unavailable without hold-visibility and applied-label proof | Native trim evaluates after submission (documented estimate); Purview output formats unverified live |
| Stale or duplicate worker writes                       | Lease owner and generation fencing on every worker write; read-only reconciliation of uncertain remote outcomes; no Graph replay after a request may have left                                                                                                                              | A remote call in flight when a lease is lost still completes; the next owner reconciles it           |
| Privilege escalation through identity or group actions | Protected targets, direct, PIM-eligible and transitive role-group checks immediately before each change, unreadable means blocked; live actions unavailable                                                                                                                                 | Transitive reads eventually consistent; none of the privilege reads verified live                    |
| Hold bypass by acknowledgement                         | Acknowledgement records only; release needs reconciliation evidence                                                                                                                                                                                                                         | A hold without evidence can stay indefinitely                                                        |
| Leaked connector certificate                           | Worker-only mount, separate read and write apps, least permissions                                                                                                                                                                                                                          | Write app compromise affects granted scopes                                                          |
| SSRF via AI endpoints                                  | Vendor allowlist, operator host list, no redirects                                                                                                                                                                                                                                          | Operator misconfiguration                                                                            |

No OWASP ASVS level is claimed. Target for production: ASVS level 2 review before go-live.
