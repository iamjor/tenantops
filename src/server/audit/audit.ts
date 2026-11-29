import { schema, type DbOrTx, db } from "../db/client";
import { redact } from "../redact";

export type AuditInput = {
  actorType: "user" | "system" | "mcp" | "assistant" | "cli";
  actorUserId?: string | null;
  mcpClientId?: string | null;
  workspaceId?: string | null;
  action: string;
  targetType?: string;
  targetId?: string;
  result: "success" | "denied" | "failure";
  detail?: Record<string, unknown>;
  correlationId?: string;
};

/**
 * Appends an audit event. The runtime database role has no UPDATE/DELETE on audit_events
 * (see src/cli/migrate.ts), so records are append-only from the application's perspective.
 * Details are redacted and bounded; never pass request bodies, tokens or tenant content.
 */
export async function audit(input: AuditInput, tx: DbOrTx = db()): Promise<void> {
  await tx.insert(schema.auditEvents).values({
    actorType: input.actorType,
    actorUserId: input.actorUserId ?? null,
    mcpClientId: input.mcpClientId ?? null,
    workspaceId: input.workspaceId ?? null,
    action: input.action,
    targetType: input.targetType ?? null,
    targetId: input.targetId ?? null,
    result: input.result,
    detail: (redact(input.detail ?? {}) as Record<string, unknown>) ?? {},
    correlationId: input.correlationId ?? null,
  });
}
