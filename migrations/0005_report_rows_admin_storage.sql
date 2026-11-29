CREATE TABLE "report_rows" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"connection_id" uuid NOT NULL,
	"source" text NOT NULL,
	"snapshot_id" uuid NOT NULL,
	"row_no" integer NOT NULL,
	"reason" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tenant_connections" ADD COLUMN "admin_storage_client_id" uuid;--> statement-breakpoint
ALTER TABLE "tenant_connections" ADD COLUMN "admin_storage_cert_ref" text;--> statement-breakpoint
ALTER TABLE "tenant_connections" ADD COLUMN "admin_storage_cert_thumbprint" text;--> statement-breakpoint
ALTER TABLE "report_rows" ADD CONSTRAINT "report_rows_connection_id_tenant_connections_id_fk" FOREIGN KEY ("connection_id") REFERENCES "public"."tenant_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "report_rows" ADD CONSTRAINT "report_rows_snapshot_id_inventory_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."inventory_snapshots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "report_rows_snapshot_row_uq" ON "report_rows" USING btree ("snapshot_id","row_no");--> statement-breakpoint
CREATE INDEX "report_rows_conn_src_snap_idx" ON "report_rows" USING btree ("connection_id","source","snapshot_id");