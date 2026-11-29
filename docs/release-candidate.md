# Release candidate

Audience: the maintainer preparing a clean-history copy of TenantOps for review or later publication. Reviewed 29 November 2026.

The development repository keeps its full history. A release candidate is a separate repository with one root commit made from a reviewed, committed tree. It carries no refs, tags, history or Git metadata from the development repository and is not a fork. The owner selected MIT on 29 November 2026. Building a candidate does not publish anything or clear publication rights and visibility; see [publication readiness](publication-readiness.md#source-publication-gates).

## Scope

This procedure describes the initial clean import or a separate review export. After the initial public import, use normal incremental commits and [Release workflow](release-workflow.md); do not recreate the public root for each feature or merge private history.

## Build

Run from a clean checkout of the development repository, after the source commit is pushed:

```bash
git status --short                      # must be empty
scripts/release/build-candidate.sh <source-commit> <new-directory>
```

The script:

1. Exports the source commit with `git archive`. Ignored and untracked files (`.env.local`, key rings, `.data/`, test output) cannot enter the candidate because the working tree is never copied.
2. Applies the candidate-only adaptations below.
3. Creates one root commit on `main` with the repository's configured author and the source commit's date, so the same source commit produces the same candidate commit.
4. Prints the source commit, candidate commit, tree, file count and a SHA-256 of the file manifest (`git ls-tree -r HEAD`). Record them with the review.

The candidate has no remote. Nothing is pushed.

## Candidate-only adaptations

Markdown blocks between a `private:start` and a `private:end` marker, each written as an HTML comment, are removed. HTML comments do not render, so the development copy looks unchanged. The build stops on unbalanced or nested markers. Do not write a complete marker comment anywhere else in Markdown, including documentation about the markers.

| File        | Removed block                                                                                                                 | Reason                                                    |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `CLAUDE.md` | The rule to mirror documentation into the maintainer's private documentation repository, and its mention in the scope section | A private workflow; contributors cannot follow or need it |

No other file is changed. Compare a candidate with its source:

```bash
git -C <new-directory> archive HEAD | tar -x -C /tmp/candidate-tree
git archive <source-commit> | tar -x -C /tmp/source-tree
diff -r /tmp/source-tree /tmp/candidate-tree    # only the adapted files differ
```

## Gates before the candidate leaves the build machine

1. A maintained secret scanner (gitleaks or trufflehog) over the candidate tree and its root commit, with findings reviewed and recorded without secret values.
2. A manual review of the adapted files and of public assets (`public/`, demo data, docs images) for organization data.
3. The target repository is private, is not a fork, and has neutral metadata (description, topics, no links to private evidence). Confirm visibility before the first push and push only `main`.
4. Verify after pushing: one root commit, the same tree identifier, the same manifest hash, still private.

A scan result belongs to one candidate commit. Any change to the source creates a new candidate, which needs its own build, scan and review; an earlier result is never carried over.

### Reviewed scanner findings

Gitleaks 8.30.1 (`gitleaks git` and `gitleaks dir`, values redacted) reported four findings on the candidate built from source `95d0cef`, all reviewed as false positives and left unchanged (no allowlist). The owner repeated both scans on 29 November 2026 for candidate `143f234` from source `4942216`: the same four rule/location matches, no new findings and no suppressions. Neither result clears a later candidate:

| Location                                      | Content                                                              | Disposition                     |
| --------------------------------------------- | -------------------------------------------------------------------- | ------------------------------- |
| `tests/integration/isolation-ai-mcp.test.ts`  | Synthetic API key used to test workspace isolation                   | Synthetic test value            |
| `tests/integration/memory-agent.test.ts`      | Synthetic secret-like input to a rejection test                      | Synthetic test value            |
| `src/server/microsoft/catalog.ts` (two lines) | Capability keys `m365.subscribed_skus` and `m365.office_activations` | Public identifiers, not secrets |

Compare a new scan against this list by location and rule; review anything else before the candidate leaves the build machine.

## Disposable installation check

Run on a separate test host with Docker, never on the production installation's host. Use a unique image tag (`TENANTOPS_IMAGE_TAG`), so the build cannot replace the `0.1.0` tags an installation on the same host may use. Use synthetic data only and keep the app on loopback; open it from your workstation through an SSH tunnel (`ssh -L 3091:127.0.0.1:3091 <test host>`), not a public port or tunnel service.

```bash
git clone <candidate or source URL> ~/tenantops-rc-check
cd ~/tenantops-rc-check
git rev-parse HEAD                              # record the tested commit
cp .env.example .env
sed -i -e 's|^APP_PORT=.*|APP_PORT=3091|' \
  -e 's|^APP_BASE_URL=.*|APP_BASE_URL=http://127.0.0.1:3091|' .env
printf 'TENANTOPS_IMAGE_TAG=rc-check-%s\n' "$(date -u +%Y%m%d%H%M)" >> .env
grep -E '^(APP_PORT|APP_BASE_URL|TENANTOPS_IMAGE_TAG)=' .env   # loopback values and the unique tag
```

`.env.example` uses a reserved HTTPS hostname for `APP_BASE_URL`, so both values must change together; a mismatch breaks sign-in links and origin checks.

Then follow [First installation](installation.md) steps 3 to 6 and 8 to 9 with `-p tenantops-rc-check` instead of `-p tenantops`, skipping step 7 (the HTTPS hostname), and use `tenantops-web:<your tag>` wherever the guide runs `tenantops-web:0.1.0` directly. A restrictive umask on the test host is fine: the PostgreSQL service installs its init script with mode 0755 itself, and the secrets keep their owner-only modes. Check:

1. Both images build; `docker compose -p tenantops-rc-check ps` shows web, worker and PostgreSQL healthy; `curl -fsS http://127.0.0.1:3091/api/ready` returns ready.
2. Migrations `0000` to `0005` applied on the fresh volume (migrator output), and the runtime role `tenantops_app` was created by initialization (no manual role or password changes).
3. Sign-in, MFA enrollment, demo workspace creation and the dashboard "Load synthetic demo data" action.
4. Footer shows only "TenantOps v0.1.0"; a logo upload replaces the mark; reset restores it.
5. `docker compose -p tenantops-rc-check up -d --force-recreate --no-build tenantops-web tenantops-worker`: services healthy again, demo data still present, the session still valid, then sign out and sign in again with MFA.
6. The update procedure's step 0 accepts `tenantops-rc-check` and stops for `tenantops` and for a misspelled name.
7. Review `.dockerignore` exclusions and both images' `docker history` for unexpected build inputs or secret values. These show exclusions and build instructions, not the complete contents of layers; inspect layer contents separately before claiming a full image secret inspection.

Do not screenshot the MFA enrollment page: it shows the account's setup secret. If such a screenshot exists, delete it and re-enroll that test account. Never add test screenshots that show enrollment secrets, third-party logos or runtime data to the repository or release assets.

If a check fails, keep the failed project's volume for diagnosis and start the retry under a new project name. Remove only this check's resources afterwards: `docker compose -p <project> down -v` for each project the check created, then the two images if the host keeps no other installation, and `~/tenantops-rc-check`. No global prune.

Publishing (making a repository public, releases, images or packages) is a separate owner decision after the [source publication gates](publication-readiness.md#source-publication-gates) pass.
