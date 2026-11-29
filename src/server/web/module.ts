import "server-only";
import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { capabilityMatrix } from "../microsoft/capabilities";
import { currentItems } from "../inventory/store";
import type { Actor, WorkspaceAccess } from "../rbac/access";

/** Props shared by module pages: capability states and which actions the viewer may start. */
export async function moduleProps(actor: Actor, access: WorkspaceAccess) {
  const caps = Object.fromEntries(
    (await capabilityMatrix(actor, access.workspace.id)).map((c) => [c.capability, c.effective ?? c.state]),
  );
  const has = (c: string) => access.capabilities.has(c as never);
  const [conn] = await db()
    .select({ id: schema.tenantConnections.id })
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, access.workspace.id))
    .limit(1);
  const skus = conn
    ? (await currentItems(conn.id, "m365.subscribed_skus")).map((s) => ({
        skuId: String(s.data.skuId),
        skuPartNumber: String(s.data.skuPartNumber),
      }))
    : [];
  return {
    workspaceId: access.workspace.id,
    capabilities: caps,
    canExport: has("exports.run"),
    allowed: {
      identity: has("identity.act"),
      licenses: has("licenses.change"),
      groups: has("groups.manage"),
      devices: has("devices.sync"),
      previews: has("previews.create"),
      scans: has("scans.run"),
    },
    skus,
  };
}
