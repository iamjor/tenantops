# ADR 0001: PostgreSQL row leases instead of a queue library

Status: accepted (v0.1.0)

## Context

The brief asked for a durable worker on PostgreSQL, using a maintained queue library if it supports leases, retries and transactions, with no Redis.

## Decision

Jobs are rows in the `jobs` table. The worker claims rows with `SELECT ... FOR UPDATE SKIP LOCKED`, sets a lease (`lease_owner`, `lease_expires_at`) and extends it with a heartbeat. An expired lease makes the job claimable again, and the handler resumes from `jobs.checkpoint`. Steps (`job_steps`), bounded events (`job_events`) and exact-item mutation records (`mutation_records`) sit next to the job.

## Why not pg-boss or graphile-worker

The job row is the authoritative domain record. It carries the approval binding, the scope lock (a partial unique index on `scope_key` for active states), Microsoft operation state, steps and the audit trail. A queue library would keep a second job record with its own state machine, which must be kept in sync with ours. The lease logic is about 150 lines (`src/server/jobs/queue.ts`) and is covered by integration tests that include crash recovery.

## Consequences

- No extra dependency or schema owned by a third party.
- Polling interval and concurrency are configurable (`WORKER_POLL_MS`, `WORKER_CONCURRENCY`). LISTEN/NOTIFY can be added later if latency matters.
- Mutating handlers never retry blindly. A crash mid-mutation resumes through reconciliation or ends as `unknown_external_outcome`.
