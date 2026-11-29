CREATE TABLE "ai_memories" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"content_enc" text NOT NULL,
	"char_count" integer NOT NULL,
	"source" text NOT NULL,
	"source_chat_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ai_memories_kind_ck" CHECK ("ai_memories"."kind" IN ('preference', 'context')),
	CONSTRAINT "ai_memories_status_ck" CHECK ("ai_memories"."status" IN ('proposed', 'accepted')),
	CONSTRAINT "ai_memories_source_ck" CHECK ("ai_memories"."source" IN ('user', 'assistant_proposal')),
	CONSTRAINT "ai_memories_size_ck" CHECK ("ai_memories"."char_count" BETWEEN 1 AND 500)
);
--> statement-breakpoint
CREATE TABLE "ai_memory_settings" (
	"user_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"retention_days" integer DEFAULT 180 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ai_memory_settings_retention_ck" CHECK ("ai_memory_settings"."retention_days" BETWEEN 1 AND 730)
);
--> statement-breakpoint
CREATE TABLE "automation_bindings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"kind" text NOT NULL,
	"webhook_path" text NOT NULL,
	"input_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"context_source" text DEFAULT 'none' NOT NULL,
	"idempotent" boolean DEFAULT false NOT NULL,
	"timeout_seconds" integer DEFAULT 60 NOT NULL,
	"status" text DEFAULT 'paused' NOT NULL,
	"schedule" jsonb,
	"schedule_next_at" timestamp with time zone,
	"owner_id" uuid NOT NULL,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "automation_bindings_kind_ck" CHECK ("automation_bindings"."kind" IN ('report', 'findings_summary', 'tasks')),
	CONSTRAINT "automation_bindings_status_ck" CHECK ("automation_bindings"."status" IN ('active', 'paused', 'disabled')),
	CONSTRAINT "automation_bindings_context_ck" CHECK ("automation_bindings"."context_source" IN ('none', 'findings', 'licenses')),
	CONSTRAINT "automation_bindings_timeout_ck" CHECK ("automation_bindings"."timeout_seconds" BETWEEN 5 AND 300)
);
--> statement-breakpoint
CREATE TABLE "automation_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"name" text NOT NULL,
	"base_url" text NOT NULL,
	"webhook_prefix" text DEFAULT 'webhook' NOT NULL,
	"health_path" text DEFAULT 'healthz' NOT NULL,
	"auth_header_name" text NOT NULL,
	"auth_secret_enc" text,
	"auth_secret_hint" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_test_at" timestamp with time zone,
	"last_test_result" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"version" integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "automation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"binding_id" uuid NOT NULL,
	"initiator_id" uuid NOT NULL,
	"trigger" text NOT NULL,
	"state" text DEFAULT 'queued' NOT NULL,
	"idempotency_key" text NOT NULL,
	"correlation_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"job_id" uuid,
	"input" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"output" jsonb,
	"http_status" integer,
	"error_code" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"slot_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"acknowledged_by" uuid,
	"acknowledged_at" timestamp with time zone,
	CONSTRAINT "automation_runs_trigger_ck" CHECK ("automation_runs"."trigger" IN ('manual', 'test', 'schedule')),
	CONSTRAINT "automation_runs_state_ck" CHECK ("automation_runs"."state" IN ('queued', 'dispatching', 'completed', 'failed', 'uncertain', 'cancelled', 'refused'))
);
--> statement-breakpoint
ALTER TABLE "ai_provider_settings" ADD COLUMN "max_turn_tokens" integer DEFAULT 60000 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_provider_settings" ADD COLUMN "max_turn_cost" double precision;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "memory_ids" jsonb;--> statement-breakpoint
ALTER TABLE "ai_memories" ADD CONSTRAINT "ai_memories_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_memories" ADD CONSTRAINT "ai_memories_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_memories" ADD CONSTRAINT "ai_memories_source_chat_id_chats_id_fk" FOREIGN KEY ("source_chat_id") REFERENCES "public"."chats"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_memory_settings" ADD CONSTRAINT "ai_memory_settings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_memory_settings" ADD CONSTRAINT "ai_memory_settings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_bindings" ADD CONSTRAINT "automation_bindings_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_bindings" ADD CONSTRAINT "automation_bindings_connection_id_automation_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."automation_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_bindings" ADD CONSTRAINT "automation_bindings_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_connections" ADD CONSTRAINT "automation_connections_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automation_runs" ADD CONSTRAINT "automation_runs_binding_id_automation_bindings_id_fk" FOREIGN KEY ("binding_id") REFERENCES "public"."automation_bindings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_memories_owner_idx" ON "ai_memories" USING btree ("owner_id","workspace_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "ai_memory_settings_pk" ON "ai_memory_settings" USING btree ("user_id","workspace_id");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_bindings_name_uq" ON "automation_bindings" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_connections_name_uq" ON "automation_connections" USING btree ("workspace_id","name");--> statement-breakpoint
CREATE UNIQUE INDEX "automation_runs_idem_uq" ON "automation_runs" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "automation_runs_binding_idx" ON "automation_runs" USING btree ("binding_id","created_at");