ALTER TABLE "jobs" ADD COLUMN "lease_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "scope_hold" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "scope_hold_released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN "scope_hold_released_by" uuid;--> statement-breakpoint
CREATE INDEX "jobs_scope_hold_idx" ON "jobs" USING btree ("scope_key") WHERE "jobs"."scope_hold" AND "jobs"."scope_hold_released_at" IS NULL;