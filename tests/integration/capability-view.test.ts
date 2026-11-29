import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import { beginSnapshot, finishSnapshot } from "../../src/server/inventory/store";
import { capabilityMatrix, capabilityState } from "../../src/server/microsoft/capabilities";

/**
 * Capability view: product support, this connection's configuration and collection evidence are
 * separate. Scoped evidence never becomes tenant-wide "available"; gated writes stay blocked by the
 * real gate (capabilityState) while the view no longer calls implemented features "unsupported".
 */
describe("capability view", () => {
  it("separates support, configuration and evidence in a live workspace", async () => {
    const { ws } = await makeWorkspace("live");
    const admin = await makeUser({ role: "admin" });
    const [conn] = await db()
      .select()
      .from(schema.tenantConnections)
      .where(eq(schema.tenantConnections.workspaceId, ws.id));
    const snap = async (source: string, status: "complete" | "partial" | "failed", items: number) => {
      const id = await beginSnapshot(ws.id, conn!.id, source, null);
      await finishSnapshot(id, { status, itemCount: items });
    };
    await snap("sharepoint.file_versions", "partial", 1000);
    await snap("m365.users", "complete", 12);
    await snap("sharepoint.storage", "failed", 0);
    const view = new Map((await capabilityMatrix(admin.actor, ws.id)).map((c) => [c.capability, c]));

    const versions = view.get("sharepoint.file_versions")!;
    expect(versions.support).toBe("implemented");
    expect(versions.effective).toBe("verified_scoped");
    expect(versions.lastRun).toMatchObject({ status: "partial", scope: "selected_sites", items: 1000 });
    expect(view.get("sharepoint.recycle_bin_beta")!.support).toBe("experimental");

    const users = view.get("m365.users")!;
    expect(users.state).toBe("unknown"); // never probed
    expect(users.effective).toBe("available"); // fresh complete tenant-wide collection

    const storage = view.get("sharepoint.storage")!;
    expect(storage.effective).toBe(storage.state);
    expect(storage.lastRun?.status).toBe("failed");

    const block = view.get("write:identity.block")!;
    expect(block.support).toBe("gated");
    expect(block.gate).toBe("privilege_coverage_unverified");
    expect(block.state).not.toBe("unsupported");
    expect(block.missing).toEqual(expect.arrayContaining(["writeClientId", "writeCertRef", "writesEnabled"]));
    expect(view.get("write:sharepoint.recycle_purge")!.gate).toBe("retention_coverage_unverified");
    expect(view.get("write:license.change")!.support).toBe("implemented");
    expect(view.get("sharepoint.version_analysis")!.missing).toEqual(
      expect.arrayContaining(["writeClientId"]),
    );

    // The enforcement gate is unchanged: gated actions remain unavailable live.
    expect(await capabilityState(conn!.id, "write:identity.block")).toBe("unsupported");
  });
});
