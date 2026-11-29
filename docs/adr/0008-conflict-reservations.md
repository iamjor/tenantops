# ADR 0008: Per-resource conflict protection and unresolved-work holds

Status: accepted (v0.1.0), 19 November 2026

## Context

A coarse scope key per job (site, group, or a hash of an exact target set) let `[A, B]` and `[B, C]` run at the same time, released protection when a job ended `partially_succeeded` with uncertain items, and let an administrator acknowledgement remove the barrier while a remote change might still be unresolved.

## Decision

- `scope_reservations` holds one row per affected resource: `site:<connection>:<url>` for both SharePoint cleanups, `identity:<connection>:<user>` for block, unblock and session revocation, `license:<connection>:<user>`, `group:<connection>:<group>`, `device:<connection>:<device>`. Keys are scoped by connection, so workspaces never collide; operation families that change the same thing share a key.
- A partial unique index on `resource_key` (unreleased rows) makes intersecting target sets conflict. Reservations are inserted in the approval transaction; a conflict rolls the approval back (`scope_busy`, or `scope_unresolved` when the other job's resource is held). Jobs approved before the table existed reserve atomically when they start, before any change.
- A terminal transition and the reservation settlement run in one transaction. Resources with an unresolved mutation record (attempted, accepted, uncertain) are marked held regardless of the job state; an unknown outcome holds every resource of the job; everything else is released.
- `acknowledgeScopeHold` records who looked at the hold and when. It never releases anything.
- `hold.reconcile` is a read-only job a human with the operation capability can request (one active per target). It releases a held resource only on completion evidence: the Graph target observed in the requested state, a complete recycle-bin read showing each uncertain item absent or present, or a correlated trim status in a recognized terminal state. A hold without evidence stays.
- Migration 0002 copies earlier acknowledgements into the new columns without treating them as releases, and backfills reservations for held and still-active approved jobs from their previews.

## Consequences

- A hold can stay indefinitely when Microsoft never provides evidence (for example a lost trim submission with undocumented status properties). Resolving it requires the remote state to become observable, not an operator decision.
- Workers must be stopped while migration 0002 runs; an older worker does not write reservations.
