import { eq } from "drizzle-orm";
import { api } from "@/server/http/api";
import { requireWorkspaceCap } from "@/server/rbac/access";
import { enqueueJob } from "@/server/jobs/queue";
import { db, schema } from "@/server/db/client";
import { DomainError } from "@/server/errors";

export const POST = api({ auth: "user" }, async ({ actor, param }) => {
  const ws = await param("ws");
  await requireWorkspaceCap(actor, ws, "scans.run");
  const [conn] = await db()
    .select({ id: schema.tenantConnections.id })
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, ws))
    .limit(1);
  if (!conn) throw new DomainError("not_found");
  const job = await enqueueJob({
    workspaceId: ws,
    connectionId: conn.id,
    type: "capability.probe",
    requestedBy: actor.user.id,
    input: {},
  });
  return { jobId: job.id };
});
