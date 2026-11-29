CREATE TABLE "scope_reservations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"job_id" uuid NOT NULL,
	"resource_key" text NOT NULL,
	"state" text DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"held_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"release_reason" text
);
--> statement-breakpoint
DROP INDEX "jobs_scope_hold_idx";--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "scope_hold_acknowledged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "scope_hold_acknowledged_by" uuid;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "scope_hold_resolved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "scope_hold_resolved_by_job" uuid;--> statement-breakpoint
ALTER TABLE "scope_reservations" ADD CONSTRAINT "scope_reservations_job_id_jobs_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."jobs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "scope_reservations_resource_uq" ON "scope_reservations" USING btree ("resource_key") WHERE "scope_reservations"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX "scope_reservations_job_idx" ON "scope_reservations" USING btree ("job_id");--> statement-breakpoint
CREATE INDEX "jobs_scope_hold_idx" ON "jobs" USING btree ("scope_key") WHERE "jobs"."scope_hold" AND "jobs"."scope_hold_resolved_at" IS NULL;--> statement-breakpoint
-- Data migration (hand-written). Earlier acknowledgements are kept as acknowledgements only; they
-- no longer release a hold, so uncertainty recorded before this migration stays protected.
UPDATE "jobs" SET "scope_hold_acknowledged_at" = "scope_hold_released_at", "scope_hold_acknowledged_by" = "scope_hold_released_by" WHERE "scope_hold_released_at" IS NOT NULL;--> statement-breakpoint
-- Backfill per-resource reservations for held jobs and still-active approved jobs, using the same
-- resource keys as src/server/operations/reservations.ts. Conflicting legacy rows keep the first.
INSERT INTO "scope_reservations" ("workspace_id", "connection_id", "job_id", "resource_key", "state", "held_at")
SELECT j."workspace_id", p."connection_id", j."id", r.key,
  CASE WHEN j."scope_hold" THEN 'held' ELSE 'active' END,
  CASE WHEN j."scope_hold" THEN now() ELSE NULL END
FROM "jobs" j
JOIN "previews" p ON p."id" = j."preview_id"
CROSS JOIN LATERAL (
  SELECT 'site:' || p."connection_id" || ':' || lower(p."scope"->>'siteUrl') AS key
    WHERE p."kind" IN ('sp.recycle_purge', 'sp.version_trim')
  UNION ALL
  SELECT 'license:' || p."connection_id" || ':' || lower(c->>'userId')
    FROM jsonb_array_elements(CASE WHEN p."kind" = 'license.change' THEN p."candidates" ELSE '[]'::jsonb END) c
  UNION ALL
  SELECT 'identity:' || p."connection_id" || ':' || lower(c->>'userId')
    FROM jsonb_array_elements(CASE WHEN p."kind" LIKE 'identity.%' THEN p."candidates" ELSE '[]'::jsonb END) c
  UNION ALL
  SELECT 'group:' || p."connection_id" || ':' || lower(p."scope"->>'groupId')
    WHERE p."kind" LIKE 'group.%'
  UNION ALL
  SELECT 'device:' || p."connection_id" || ':' || lower(c->>'deviceId')
    FROM jsonb_array_elements(CASE WHEN p."kind" = 'intune.sync' THEN p."candidates" ELSE '[]'::jsonb END) c
) r
WHERE r.key IS NOT NULL
  AND (j."scope_hold" OR j."state" IN ('queued', 'running', 'submitted_external', 'verifying', 'cancel_requested'))
ON CONFLICT DO NOTHING;
