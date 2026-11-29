# TenantOps

Self-hosted administration platform for Microsoft 365 tenants: service health, licensing, identity security, SharePoint storage operations, Intune compliance, groups and Teams, Exchange shared mailboxes, application credential expiry, Defender alerts, tasks, an AI assistant and an MCP endpoint.

Version 0.1.0 preview. Licensed under MIT. See the evidence and known limitations below before using an installation.

## Status

Not production-ready. Every feature is tested with synthetic data, a disposable PostgreSQL and fixture or fake providers. An owner-operated test installation runs the Docker deployment; live tenant behavior is only partly observed and not accepted. Tenant changes that cannot prove their safety preconditions (SharePoint purge and trim, identity and group actions) are unavailable by design.

| Document                                               | Content                                                                                                                          |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- |
| [Publication readiness](docs/publication-readiness.md) | Evidence matrix (implementation, synthetic, owner-reported live, pending, public source, production), blockers, production gates |
| [Feature support](docs/feature-support.md)             | Every feature with API, permission, configuration and limits                                                                     |
| [Implementation status](docs/IMPLEMENTATION_STATUS.md) | Per-module matrix                                                                                                                |
| [Known limitations](docs/known-limitations.md)         | What is partial, unverified or unavailable                                                                                       |

## Architecture in one paragraph

A Next.js (App Router) web application and a Node worker share one TypeScript codebase and one PostgreSQL database. The web app serves the UI and JSON APIs, runs authentication and authorization, and creates previews and approvals. It never calls Microsoft. The worker claims durable jobs with row leases, collects inventory through Microsoft Graph (app-only certificate via MSAL) and a versioned PowerShell script catalog (PnP.PowerShell, ExchangeOnlineManagement), and executes approved operations. Details: [docs/architecture.md](docs/architecture.md).

## Stack (pinned and tested)

| Area      | Choice                                                                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Runtime   | Node.js 24.22.3 LTS                                                                                                                                                            |
| Web       | Next.js 16.4.6, React 19.3.1, TypeScript 6.0.3 (strict), Tailwind CSS 4.3.5, Radix primitives (radix-ui 1.8.1), lucide-react 1.75.0, Inter (local, @fontsource-variable/inter) |
| Data      | PostgreSQL 18.6 (image postgres:18.6-bookworm), Drizzle ORM 0.45.4, postgres.js 3.4.9                                                                                          |
| Auth      | openid-client 6.9.0, @node-rs/argon2 2.2.2 (Argon2id), otpauth 9.6.0, jose 6.2.17 (ADR 0002)                                                                                   |
| Microsoft | @azure/msal-node 7.2.2; PowerShell 7.6.10 LTS, PnP.PowerShell 3.5.0, ExchangeOnlineManagement 3.9.2                                                                            |
| AI        | @anthropic-ai/sdk 1.10.0, openai 7.60.0 (also OpenRouter), @google/genai 3.6.0, ollama 0.6.4                                                                                   |
| MCP       | @modelcontextprotocol/sdk 1.32.2 (Streamable HTTP, protocol 2025-11-25)                                                                                                        |
| Tests     | Vitest 5.1.1, Playwright 1.65.1, @axe-core/playwright 4.14.0, Pester 6.2.0, embedded-postgres 18.6.0-beta.19 (tests only)                                                      |

## Prerequisites

- Development: Node.js 24 LTS, npm 11. Optional: PowerShell 7.6 with the modules above for the PowerShell tests.
- Installation: one x86_64 Linux host with Docker Engine and Compose v2, an HTTPS hostname (Cloudflare Tunnel or a reverse proxy). See [docs/installation.md](docs/installation.md).
- Microsoft 365: your own app registrations, consented by a tenant administrator. Nothing is preconfigured.

## Credentials are separate

| Credential                             | Used by                                            | Purpose                                                             |
| -------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------- |
| Read app (certificate)                 | Worker                                             | All inventory reads                                                 |
| Write app (certificate)                | Worker                                             | Approved changes only, never reads; optional                        |
| Tenant admin storage app (certificate) | Worker                                             | Optional SharePoint admin storage read; never the read or write app |
| Entra SSO app (client secret)          | Web                                                | Optional user sign-in                                               |
| AI provider key                        | Web (stored encrypted with the key ring)           | Optional assistant                                                  |
| Key ring file                          | Web, worker                                        | Encrypts stored secrets; back up separately from the database       |
| Database URLs                          | Web, worker (app role), migration job (owner role) | Least-privilege database access                                     |

Certificates, the key ring and database URLs are files mounted from `secrets/`, which Git and the Docker build ignore; keys entered in the app are stored encrypted. There are no default accounts or keys. Details: [docs/connector-setup.md](docs/connector-setup.md), [docs/security-model.md](docs/security-model.md).

## Local development

```bash
npm ci
node scripts/dev-db.mjs &                       # disposable PostgreSQL on 127.0.0.1:55433 (dev only)
npx tsx src/cli/main.ts generate-key --file .data/keyring.json
cp .env.example .env.local                      # then set the local values below
```

`.env.local` for development (git-ignored):

```bash
APP_BASE_URL=http://127.0.0.1:3999
DATABASE_URL=postgres://tenantops_app:devonly-app@127.0.0.1:55433/tenantops
MIGRATION_DATABASE_URL=postgres://postgres:devonly@127.0.0.1:55433/tenantops
TENANTOPS_ROOT_KEY_FILE=.data/keyring.json
TENANTOPS_SECRET_DIR=.data/secrets
TENANTOPS_ENABLE_TEST_PROVIDER=true
```

```bash
set -a; . ./.env.local; set +a
npx tsx src/cli/main.ts migrate
npx tsx src/cli/main.ts bootstrap-admin --email admin@example.com --name "Admin"   # prints a single-use setup link
npx tsx src/cli/main.ts create-workspace --name "Demo" --mode demo
npx next dev -H 127.0.0.1 -p 3999 &
npx tsx src/worker/main.ts &
```

Open the setup link, set a password, sign in and enroll an authenticator (required for admins). In a demo workspace, choose "Load synthetic demo data" on the dashboard.

## Tests

```bash
npm run lint && npm run typecheck
npx vitest run --project unit
npx vitest run --project integration            # embedded PostgreSQL, synthetic fixtures
npm run test:e2e:isolated   # production build E2E from a synthetic copy (never loads .env.local)
pwsh -NoProfile -File scripts/powershell/tests/Invoke-TenantOpsPester.ps1
```

Results and the evidence status of every check are in [docs/testing.md](docs/testing.md).

## Deployment

Docker Compose with three services (web, worker, postgres), file-mounted secrets and a loopback-only web port for a host `cloudflared`, or a shared network for a containerized `cloudflared`. First installation: [docs/installation.md](docs/installation.md). Updates and topologies: [docs/deployment.md](docs/deployment.md). Backups: [docs/backup-restore.md](docs/backup-restore.md). Microsoft setup: [docs/connector-setup.md](docs/connector-setup.md) and [docs/permission-matrix.md](docs/permission-matrix.md).

## Documentation

All operator documentation is in [docs/](docs/index.md) and is also rendered inside the app at `/docs` for signed-in users.

## Release workflow

Reusable features are ported as reviewed, sanitized changes while this repository keeps its own continuous history. Private development history and installation data are never merged here. See [Release workflow](docs/release-workflow.md).

## Security and contributions

Report vulnerabilities as described in [SECURITY.md](SECURITY.md). Contribution rules are in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Copyright (c) 2026 Jomar Oliver Reyes. Licensed under the [MIT License](LICENSE). Retain the copyright and license notice in copies or substantial portions of the software. Third-party components keep their own licenses ([THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)). License selection does not clear publication rights or authorize publication; see [publication readiness](docs/publication-readiness.md).
