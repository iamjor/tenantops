# Architecture

Version 0.1.0, reviewed 21 November 2026. Diagrams are Mermaid flowchart source (rendered by GitHub and by the TenantOps knowledge center with its local renderer, `src/lib/diagram.ts`). Solid boxes are built; dashed boxes marked "planned" do not exist in this release (none are left after the memory and automation release). Dashed outlines around groups of boxes are trust or deployment boundaries.

## System context (C4 level 1)

Who uses TenantOps and which external systems it talks to. Only the worker contacts Microsoft 365 APIs; the web process handles sign-in, the UI, the JSON API, the MCP endpoint and assistant chats.

```mermaid
flowchart LR
  %% @pos ops 0 0
  %% @pos mcpc 0 2
  %% @pos tunnel 1 1
  %% @pos to 2 1
  %% @pos entra 2 0
  %% @pos m365 3 1
  %% @pos ai 3 2
  %% @pos n8n 2 3
  ops(["Admins and operators<br/>browser, EN/DE"])
  mcpc(["MCP clients<br/>configured manually"])
  tunnel["Cloudflare Tunnel<br/>TLS, optional Access"]
  to["TenantOps<br/>web, worker, PostgreSQL"]
  entra(["Microsoft Entra ID<br/>sign-in, token endpoint"])
  m365(["Microsoft 365 tenant<br/>Graph, SharePoint,<br/>Exchange, Purview,<br/>Intune, Defender"])
  ai(["AI providers<br/>vendor API or<br/>approved Ollama"])
  n8n(["n8n<br/>allowlisted workflows"])
  class tunnel external
  ops -->|"HTTPS"| tunnel
  mcpc -->|"HTTPS, bearer token"| tunnel
  tunnel -->|"HTTP to loopback port"| to
  to -->|"OIDC, if configured"| entra
  to -->|"certificate"| m365
  to -->|"user-started chat"| ai
  to -->|"webhook run request"| n8n
```

## Containers (C4 level 2)

```mermaid
flowchart LR
  %% @pos browser 0 1
  %% @pos cf 1 1
  %% @pos web 2 1
  %% @pos worker 2 3
  %% @pos db 3 2
  %% @pos ai 4 1
  %% @pos m365 4 3
  browser(["Browser"])
  subgraph host ["Single host: Docker Compose project"]
    cf["cloudflared<br/>host service"]
    web["tenantops-web<br/>UI, API, MCP, chat"]
    worker["tenantops-worker<br/>jobs, collectors,<br/>PowerShell"]
    db[("tenantops-postgres<br/>internal network only")]
  end
  ai(["AI providers"])
  m365(["Microsoft 365"])
  browser -->|"HTTPS via tunnel"| cf
  cf -->|"127.0.0.1:3080"| web
  web -->|"SQL, runtime role"| db
  worker -->|"SQL, leases"| db
  web -->|"sanitized context"| ai
  worker -->|"certificate, app-only"| m365
```

| Container                    | Technology                                                                    | Responsibility                                                                                         | Holds secrets                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| tenantops-web                | Next.js 16 standalone, Node 24                                                | UI, JSON API, auth, RBAC, previews and approvals, SSE, MCP endpoint, AI chat (calls providers)         | DB runtime URL, key ring (to decrypt AI keys and TOTP seeds), SSO client secret |
| tenantops-worker             | Node 24, PowerShell 7.6, PnP.PowerShell 3.5.0, ExchangeOnlineManagement 3.9.2 | Job execution: collectors, capability discovery, approved operations, maintenance, read-only schedules | DB runtime URL, key ring, connector certificates (read-only mount)              |
| tenantops-postgres           | PostgreSQL 18.6                                                               | Authoritative store, including organization logo bytes                                                 | Owner password                                                                  |
| tenantops-migrate (one-shot) | web image                                                                     | Schema migrations and runtime grants                                                                   | Owner URL                                                                       |

The web app never contacts Microsoft 365 APIs. Only the worker holds connector certificates. The SSO client secret is mounted into web only (`compose.sso.yaml`); the worker always gets blank SSO settings.

## Authentication

Local accounts and Microsoft Entra accounts both end in a server-side session. Privileged actions additionally need a recent strong reauthentication. The Microsoft path exists only when Entra sign-in is fully configured.

```mermaid
flowchart LR
  %% @pos user 0 1
  %% @pos login 1 0
  %% @pos mfa 2 0
  %% @pos start 1 2
  %% @pos entra 2 2
  %% @pos cb 3 2
  %% @pos session 4 1
  %% @pos reauth 4 0
  user(["User browser"])
  login["Local sign-in<br/>email and password"]
  mfa["Second factor<br/>TOTP or recovery code"]
  start["SSO start<br/>state, nonce, PKCE"]
  entra(["Microsoft Entra ID<br/>single tenant"])
  cb["SSO callback<br/>token checks,<br/>tenant and object ID"]
  session[("Server-side session<br/>HttpOnly cookie")]
  reauth["Strong reauthentication<br/>password and TOTP,<br/>or Entra step-up"]
  user -->|"local account"| login
  login -->|"password ok"| mfa
  mfa -->|"active"| session
  user -->|"Microsoft, if configured"| start
  start -->|"authorize"| entra
  entra -->|"code"| cb
  cb -->|"active, standard role"| session
  session -->|"privileged action"| reauth
```

- Local: Argon2id password, then TOTP or a single-use recovery code. Admins must enroll MFA. Generic errors and failure-based rate limits per account.
- Entra: openid-client authorization code flow with PKCE, state and nonce; single-use transactions; issuer and audience validated; the account is bound to tenant ID plus object ID, never email; access needs an invitation or an app-role mapping; SSO never creates an admin.
- Strong reauthentication: local accounts enter password and a TOTP code; Entra accounts need a Conditional Access authentication context (`ENTRA_SSO_REQUIRED_ACRS`), otherwise privileged actions stay blocked for them.

## Data collection and jobs

```mermaid
flowchart LR
  %% @pos trig 0 1
  %% @pos api 1 1
  %% @pos q 2 1
  %% @pos worker 3 1
  %% @pos demo 4 0
  %% @pos live 4 2
  %% @pos snap 3 3
  %% @pos find 2 3
  trig(["Operator or schedule<br/>scans.run"])
  api["Web API<br/>refresh, probe"]
  q[("jobs table<br/>queued, leases")]
  worker["Worker<br/>claim, heartbeat"]
  demo["Demo fixtures<br/>synthetic, no tenant"]
  live(["Microsoft 365<br/>Graph and PowerShell"])
  snap[("Snapshots and items<br/>per source")]
  find["Findings evaluation<br/>complete sources only"]
  trig -->|"refresh request"| api
  api -->|"enqueue"| q
  q -->|"claim"| worker
  worker -->|"demo workspace"| demo
  worker -->|"live, certificate"| live
  worker -->|"snapshot per source"| snap
  snap -->|"re-evaluate"| find
```

1. A user with `scans.run` queues `inventory.refresh` (Refresh buttons, dashboard "Refresh all modules", SharePoint "Scan selected sites") or an admin-enabled schedule does. Deep scans (`sharepoint.file_versions`, experimental `sharepoint.recycle_bin_beta`) are separate: a signed-in user queues them for at most 5 selected Graph sites through `POST /api/w/{ws}/deep-scan`; module refreshes, schedules, the assistant and `/refresh` never include them. Refreshes that include `groups.groups` may use 8 executions (group enrichment is resumable over all groups); deep scans size their executions from the chosen file budget. Their requests pass the read-path allowlist in `src/server/microsoft/collectors/read-paths.ts` (GET only, four documented endpoints, validated identifiers and next links). Connection "Run capability discovery" queues `capability.probe`.
2. The worker claims the job (lease and heartbeat), builds clients for the workspace mode (fixtures for demo, MSAL and the PowerShell runner for live) and runs each collector.
3. Each source gets an `inventory_snapshots` row. Items are upserted into `inventory_items`. Only a complete snapshot marks unseen items `missing_since`.
   - The job checkpoint holds the source in progress, its snapshot id and the collector checkpoint. After a worker interruption or a deferred continuation the same snapshot is reused, so earlier records stay attributed to it; the item count is the number of distinct records in the snapshot.
   - A collector can report remaining work (`continuation`): the job returns to `queued` with a run-after time (for example Retry-After) and the same checkpoint, within its attempt budget. Snapshots of a job that is cancelled while queued or stopped by the framework are closed as cancelled or failed.
   - Graph reads share one throttle gate per job client and never shorten Retry-After; a wait beyond the inline limit or the collector deadline defers instead.
   - The job API returns steps through a safe projection (`src/server/jobs/step-details.ts`): counters, a presentation state and allowlisted diagnostics, never raw step details.
4. Findings are re-evaluated for evaluators whose sources all completed. Failed sources keep prior findings open and show as failed or partial, never as healthy.

Job types: `inventory.refresh`, `capability.probe`, `sp.version_report`, `sp.recycle_purge`, `sp.version_trim`, `graph.action` (license, identity, group, Intune sync) and `hold.reconcile`.

## Preview, approval and refusal

```mermaid
flowchart LR
  %% @pos req 0 0
  %% @pos prev 1 0
  %% @pos appr 2 0
  %% @pos job 3 0
  %% @pos refused 1 1
  %% @pos rejected 2 1
  %% @pos exec 3 1
  %% @pos hold 2 2
  %% @pos verify 3 2
  req(["Requester<br/>user, assistant or MCP"])
  prev["Preview<br/>exact list, hash, expiry"]
  appr["Human approval<br/>strong reauth, hash match"]
  job["Job<br/>scope reservations"]
  refused["Refused<br/>live unavailable or<br/>nothing eligible"]
  rejected["Rejected or expired<br/>nothing runs"]
  exec["Execution<br/>re-checks each step"]
  hold["Scope hold<br/>read-only reconcile"]
  verify["Verification<br/>fresh reads, final state"]
  req -->|"create preview"| prev
  prev -->|"review"| appr
  appr -->|"approve"| job
  prev -->|"gate refuses"| refused
  appr -->|"reject or expiry"| rejected
  job -->|"claim, consume approval"| exec
  exec -->|"unknown outcome"| hold
  exec -->|"submitted"| verify
```

- The assistant and MCP clients can create previews but never approve or execute them.
- Approval needs the capability for the operation, MFA (local accounts), a recent strong reauthentication and the exact preview hash. Approvals are single use.
- Live SharePoint purge and trim (`retention_coverage_unverified`) and live identity and group actions (`privilege_coverage_unverified`) are refused at capability lookup, preview creation, approval and execution. Demo workspaces run them against synthetic fixtures.
- States: queued, running, awaiting_approval, submitted_external, verifying, succeeded, partially_succeeded, failed, cancel_requested, cancelled, unknown_external_outcome.

## AI and MCP boundaries

```mermaid
flowchart LR
  %% @pos user 0 1
  %% @pos client 0 2
  %% @pos chat 1 0
  %% @pos policy 2 0
  %% @pos tools 2 1
  %% @pos mcp 1 2
  %% @pos prov 3 0
  %% @pos data 3 1
  %% @pos memory 0 0
  user(["User with ai.use"])
  client(["MCP client<br/>scoped token"])
  subgraph web ["TenantOps web process"]
    chat["Assistant run<br/>bounded steps"]
    policy["Data policy<br/>sanitized by default"]
    tools["Tool layer<br/>authority per call,<br/>no approval tool"]
    mcp["MCP endpoint<br/>rate limited"]
  end
  prov(["AI provider<br/>vendor or approved Ollama"])
  data[("Inventory, findings,<br/>tasks, jobs")]
  memory[("Assistant memory<br/>per user, encrypted")]
  user -->|"message"| chat
  chat -->|"context"| policy
  policy -->|"sanitized request"| prov
  chat -->|"tool calls"| tools
  client -->|"tools/call"| mcp
  mcp -->|"tool calls"| tools
  tools -->|"reads, previews only"| data
  chat --> memory
```

- Effective MCP tools are the intersection of the token's tools and the token owner's current capabilities. Tool results follow the workspace data policy.
- Memory belongs to one user in one workspace, is off by default, is encrypted with the key ring and is used only after the owner saved or accepted it. Memory text passes the data policy before it reaches a provider. The memory proposal tool exists only inside the assistant run, never in MCP.
- Each assistant run has step, tool call, token, optional cost and wall-clock limits, rechecks the user's account, membership and capability before every tool call, and ends with a visible status.

## Automation runs

```mermaid
flowchart LR
  %% @pos person 0 0
  %% @pos sched 0 2
  %% @pos api 1 0
  %% @pos q 1 1
  %% @pos worker 2 1
  %% @pos check 2 2
  %% @pos guard 3 1
  %% @pos n8n 4 1
  %% @pos tasks 3 2
  person(["Member with<br/>automations.run"])
  sched["Schedule tick<br/>worker, slot key"]
  api["Run request<br/>typed input, reauth"]
  q[("automation_runs and<br/>jobs, one per binding")]
  worker["Worker job<br/>automation.run"]
  check["Authority recheck<br/>owner or initiator"]
  guard["Outbound guard<br/>allowlist, DNS, TLS,<br/>no redirects"]
  n8n(["n8n production<br/>webhook"])
  tasks[("Private tasks<br/>for the initiator")]
  person -->|"run or test run"| api
  api -->|"queue"| q
  sched -->|"due slot"| q
  q -->|"claim"| worker
  worker -->|"verify"| check
  worker -->|"POST, header auth"| guard
  guard -->|"one request"| n8n
  worker -->|"tasks result"| tasks
```

- Completed only with a contract answer from a Respond to Webhook node. "Workflow got started", a generic answer, a timeout or a cut connection after sending is **uncertain** and never retried; a person reviews it with the correlation ID.
- n8n cannot call back into TenantOps through this path, and no automation can approve or execute tenant changes.

## Deployment and backup

```mermaid
flowchart LR
  %% @pos cfd 0 0
  %% @pos web 1 0
  %% @pos worker 1 1
  %% @pos pg 2 0
  %% @pos secrets 2 1
  %% @pos dump 3 0
  %% @pos keycopy 3 1
  %% @pos drill 4 0
  subgraph singlehost ["Single host"]
    cfd["cloudflared<br/>existing connector"]
    web["tenantops-web"]
    worker["tenantops-worker"]
    pg[("PostgreSQL volume<br/>tenantops-pgdata")]
    secrets[("secrets directory<br/>key ring, DB URLs, certs")]
  end
  dump[("Database dump<br/>off-host copy")]
  keycopy[("Key ring copy<br/>separate custody")]
  drill["Restore drill<br/>separate project"]
  cfd -->|"loopback HTTP"| web
  web -->|"SQL"| pg
  worker --> pg
  worker -->|"read-only mounts"| secrets
  pg -->|"pg_dump"| dump
  secrets -->|"copy once per key"| keycopy
  dump -->|"restore"| drill
  keycopy -->|"same key ring"| drill
```

A database dump alone cannot restore encrypted values (TOTP seeds, AI keys): the matching key ring is required. Restore always goes into a separate project and volume, never over the source. Procedures: [deployment.md](deployment.md), [backup-restore.md](backup-restore.md).

## Trust boundaries

| Boundary                 | Control                                                                                                                     |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Internet to web          | Cloudflare Tunnel (TLS), optional Access; app authentication always required; CSP; same-origin check on writes; rate limits |
| Browser to API           | HttpOnly SameSite=Lax session cookie, `__Host-` prefix on HTTPS; JSON size limits; zod validation; no secrets in responses  |
| Web/worker to PostgreSQL | Private Docker network (internal), runtime role with DML only, no UPDATE/DELETE on audit_events                             |
| Worker to Microsoft      | App-only certificate credentials, separate read and write apps, least permissions (permission-matrix.md)                    |
| Worker to PowerShell     | Fixed script catalog, `spawn` without shell, stdin JSON, minimal environment, bounded output and timeouts                   |
| Web to AI providers      | Vendor allowlist or operator-approved hosts, redirects refused, sanitized context by default                                |
| MCP clients to web       | Scoped TenantOps bearer tokens only (hashed, expiring, revocable); OAuth JWTs rejected                                      |
| Public branding images   | `/api/branding/{logo,logo-dark,icon}` serve stored PNG bytes only; everything else under `/api` needs a session             |

## Code layout

| Path                              | Contents                                                |
| --------------------------------- | ------------------------------------------------------- |
| `src/app`                         | Pages and route handlers (`/api/...`, `/api/mcp/[ws]`)  |
| `src/server/auth`                 | Sessions, passwords, TOTP, recovery, OIDC               |
| `src/server/rbac`                 | Capabilities, actor resolution, privileged checks       |
| `src/server/jobs`                 | Queue, framework, handlers                              |
| `src/server/microsoft`            | Catalog, Graph client, collectors, capability discovery |
| `src/server/operations`           | Previews, approvals, live availability, reservations    |
| `src/server/ai`, `src/server/mcp` | Assistant, providers, tools, MCP                        |
| `src/server/docs`                 | Knowledge center manifest, reading and search           |
| `src/server/demo`                 | Synthetic tenant (demo workspaces and tests)            |
| `scripts/powershell`              | Versioned script catalog and Pester tests               |
| `migrations`                      | Drizzle SQL migrations                                  |

## Resource estimates (not measured)

These are planning estimates from local observation, not measurements: web about 200 to 350 MB RSS, worker about 150 MB plus about 150 to 300 MB per running PowerShell process, PostgreSQL 100 to 300 MB for a small tenant. Defaults: worker concurrency 2, PowerShell timeout 15 minutes, 8 MB output cap per script, log rotation 3 x 10 MB per container.
