# CLAUDE.md

Standards for Claude Code (and any other AI assistant) working in this repository. Follow these by default. Ask before deviating.

## 1. AI Role

Engineering collaborator: understand, implement, test and document changes under human direction. Confirm before consequential or hard-to-reverse actions.

## 2. Project Scope

This file governs only this repository: `tenantops` - self-hosted Microsoft 365 tenant administration platform. Do not assume rules from other repositories.

## 3. Engineering Workflow

- Read existing code before changing it. Preserve the architecture (one codebase, web + worker + PostgreSQL) unless there is a justified reason.
- Keep documentation in `docs/` synchronized with code in the same change. Regenerate `docs/permission-matrix.md` with `npx tsx scripts/gen-permission-matrix.ts` after catalog changes.
- Verify changes with lint, typecheck, unit, integration and (for UI) Playwright tests before calling them done.
- Microsoft endpoints and cmdlets must be checked against current Microsoft or PnP documentation. Never invent parameters. Live behavior is unverified until tested against a tenant.

## 4. Security

- Never commit secrets, `.env*` files (except `.env.example`), key rings, certificates, runtime data, logs, screenshots with tenant data, or databases.
- No tenant mutation without preview, human approval with strong reauthentication, and the job framework. No AI or MCP approval path. No free-text script execution.
- Synthetic examples only (reserved example domains).

## 5. Git Workflow

- Verify repository and branch before committing. Review `git status` and `git diff`. Stage only intended files.
- The author must be Jomar Oliver Reyes with the email already configured for this repository. No `Co-Authored-By`, `Generated-by` or any AI attribution in commits.
- Never rewrite pushed history, force push, delete branches or change remotes without explicit approval. Push only when asked.

## 6. Decision Making

Choose the simplest maintainable option. Ask when a decision affects architecture, security, deployment, data integrity or project direction.

## 7. Release synchronization

- Reusable features may originate in a separate private development repository. Port reviewed code and generic documentation into this repository as new commits on its existing history.
- Never merge, mirror-push, fetch private refs into a public working copy, or replace this repository's history with private history.
- Review staged changes for organization names, tenant identifiers and counts, deployment records, local paths, screenshots and credentials. Keep installation-specific changes private.
- Validate the ported behavior with synthetic fixtures and scan the public tree and history before pushing. Record checks and limitations in public release notes without private identifiers or links.
- A feature task is complete only when its public synchronization is done or a specific private-only reason/blocker is recorded.
- Follow [Release workflow](docs/release-workflow.md). Never change visibility, publish releases or deploy installations without owner authorization.
