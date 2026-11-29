import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults, graphFaults, graphJson } from "../helpers/faults";
import { claimSpecificJob, enqueueJob, getJobDetail } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import "../../src/server/jobs/handlers";
import { refreshMaxAttempts } from "../../src/server/microsoft/catalog";

/**
 * Group enrichment at a scale beyond the former 5,000-group cap, with owners and member counts as
 * separate operations, the documented advanced-query contract for owners, owner paging, limited
 * information owners, unreadable counts and resumable continuation. Synthetic data only.
 */

afterEach(() => clearFaults());

const N = 5200;
const gid = (i: number) => `9a000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;

type Plan = {
  owners?: (
    i: number,
    req: { headers?: Record<string, string>; url: string },
  ) => ReturnType<typeof graphJson> | null;
  count?: (
    i: number,
  ) =>
    ReturnType<typeof graphJson> | { status: number; headers: Headers; body: unknown; text: string } | null;
  throttleOnceAt?: number;
};

function tenant(plan: Plan = {}) {
  const seen = {
    owners: 0,
    counts: 0,
    listCounts: 0,
    countAccept: new Set<string>(),
    ownerHeaders: new Set<string>(),
  };
  let throttled = false;
  graphFaults((req, path) => {
    const url = new URL(req.url);
    if (path === "/groups") {
      const page = Number(url.searchParams.get("$skiptoken") ?? "0");
      const value = [];
      for (let i = page * 999; i < Math.min(N, (page + 1) * 999); i++)
        value.push({
          id: gid(i),
          displayName: `Synthetic group ${i}`,
          groupTypes: ["Unified"],
          securityEnabled: false,
          mailEnabled: true,
        });
      const next = (page + 1) * 999 < N ? new URL(req.url) : null;
      next?.searchParams.set("$skiptoken", String(page + 1));
      return graphJson(200, { value, ...(next ? { "@odata.nextLink": next.href } : {}) });
    }
    const o = /^\/groups\/9a000000-0000-4000-8000-([0-9a-f]{12})\/owners$/.exec(path);
    if (o) {
      const i = parseInt(o[1]!, 16);
      seen.owners++;
      seen.ownerHeaders.add(`${req.headers?.ConsistencyLevel ?? ""}|${url.searchParams.get("$count") ?? ""}`);
      // Documented contract: query parameters on this relationship need advanced queries.
      if (req.headers?.ConsistencyLevel !== "eventual" || url.searchParams.get("$count") !== "true")
        return graphJson(400, { error: { code: "Request_UnsupportedQuery", message: "SYNTHETIC-RAW" } });
      const custom = plan.owners?.(i, req);
      if (custom) return custom;
      // Every 10th group has no owner; others have one limited-information owner (no name).
      return graphJson(200, {
        value:
          i % 10 === 0
            ? []
            : [{ "@odata.type": "#microsoft.graph.user", id: `owner-${i}`, displayName: null }],
      });
    }
    const c = /^\/groups\/9a000000-0000-4000-8000-([0-9a-f]{12})\/members\/\$count$/.exec(path);
    if (c) {
      const i = parseInt(c[1]!, 16);
      seen.counts++;
      seen.countAccept.add(String(req.headers?.Accept ?? ""));
      if (plan.throttleOnceAt === i && !throttled) {
        throttled = true;
        return {
          ...graphJson(429, { error: { code: "TooManyRequests" } }),
          headers: new Headers({ "retry-after": "900" }),
        };
      }
      const custom = plan.count?.(i);
      if (custom) return custom;
      return {
        status: 200,
        headers: new Headers({ "content-type": "text/plain" }),
        body: undefined,
        text: String(i % 50),
      };
    }
    // Documented fallback: /members?$count=true with ConsistencyLevel returns @odata.count.
    const l = /^\/groups\/9a000000-0000-4000-8000-([0-9a-f]{12})\/members$/.exec(path);
    if (l) {
      seen.listCounts++;
      const u = new URL(req.url);
      if (req.headers?.ConsistencyLevel !== "eventual" || u.searchParams.get("$count") !== "true")
        return graphJson(400, { error: { code: "Request_UnsupportedQuery" } });
      return graphJson(200, { value: [{ id: "m" }], "@odata.count": parseInt(l[1]!, 16) % 50 });
    }
    return null;
  });
  return seen;
}

async function setup() {
  const { ws } = await makeWorkspace("demo");
  const admin = await makeUser({ role: "admin" });
  const [conn] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, ws.id));
  return { ws, admin, conn: conn! };
}

async function refresh(wsId: string, connId: string, userId: string) {
  const sources = ["groups.groups"];
  const job = await enqueueJob({
    workspaceId: wsId,
    connectionId: connId,
    type: "inventory.refresh",
    requestedBy: userId,
    input: { sources },
    maxAttempts: refreshMaxAttempts(sources),
  });
  return job.id;
}

async function runOnce(jobId: string) {
  const job = await claimSpecificJob(jobId, "w", 60);
  if (!job) throw new Error("not claimable");
  await executeJob(job, "w", 60);
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  return j!;
}

async function ownerless(wsId: string) {
  const rows = await db()
    .select()
    .from(schema.findings)
    .where(
      and(
        eq(schema.findings.workspaceId, wsId),
        eq(schema.findings.kind, "group_without_owner"),
        eq(schema.findings.status, "open"),
      ),
    );
  return rows.length;
}

async function groups(connId: string) {
  return db()
    .select()
    .from(schema.inventoryItems)
    .where(
      and(eq(schema.inventoryItems.connectionId, connId), eq(schema.inventoryItems.source, "groups.groups")),
    );
}

describe("group enrichment", () => {
  it("uses the documented @odata.count fallback when /$count is rejected, owners unaffected", async () => {
    const { ws, admin, conn } = await setup();
    const seen = tenant({
      count: () => graphJson(406, { error: { code: "NotAcceptable", message: "SYNTHETIC-RAW" } }),
    });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const job = await runOnce(jobId);
    expect(job.state).toBe("succeeded");
    expect([...seen.countAccept]).toEqual(["text/plain"]);
    expect(seen.listCounts).toBe(N);
    const rows = await groups(conn.id);
    expect(
      rows.every((r) => r.data.memberCountStatus === "ok" && r.data.memberCountMethod === "list_count"),
    ).toBe(true);
    expect(rows.every((r) => r.data.ownerStatus === "ok")).toBe(true);
    expect(rows.find((r) => r.externalId === gid(17))!.data.memberCount).toBe(17);
  }, 180_000);

  it("enriches every group beyond 5,000 with the advanced-query owner contract", async () => {
    const { ws, admin, conn } = await setup();
    const seen = tenant();
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const job = await runOnce(jobId);
    expect(job.state).toBe("succeeded");
    expect([...seen.ownerHeaders]).toEqual(["eventual|true"]);
    const rows = await groups(conn.id);
    expect(rows).toHaveLength(N);
    expect(rows.every((r) => r.data.ownerStatus === "ok" && r.data.memberCountStatus === "ok")).toBe(true);
    const last = rows.find((r) => r.externalId === gid(N - 1))!.data;
    expect(last).toMatchObject({ ownerCount: 1, ownersLimitedInfo: 1, memberCount: (N - 1) % 50 });
    const step = (await getJobDetail(admin.actor, ws.id, jobId)).steps.find(
      (s) => s.key === "groups.groups",
    )!;
    expect(step.diagnostics?.coverage).toMatchObject({ groupsListed: N, ownersRead: N, memberCountsRead: N });
    // Complete snapshot: groups with a complete, empty owner list are reported (520 of them).
    expect(await ownerless(ws.id)).toBe(N / 10);
  }, 180_000);

  it("keeps owners when counts fail, stops a uniformly refused operation and never infers ownerless", async () => {
    const { ws, admin, conn } = await setup();
    const seen = tenant({
      count: () =>
        graphJson(403, { error: { code: "Authorization_RequestDenied", message: "SYNTHETIC-RAW" } }),
    });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const job = await runOnce(jobId);
    expect(job.state).toBe("partially_succeeded");
    expect(seen.counts).toBeLessThan(20); // stopped after the first uniform refusals, not 5,200 times
    const rows = await groups(conn.id);
    expect(rows.filter((r) => r.data.ownerStatus === "ok")).toHaveLength(N);
    expect(rows.filter((r) => r.data.memberCountStatus === "not_attempted").length).toBeGreaterThan(N - 20);
    expect(rows.every((r) => r.data.memberCount === null)).toBe(true);
    const step = (await getJobDetail(admin.actor, ws.id, jobId)).steps.find(
      (s) => s.key === "groups.groups",
    )!;
    expect(step.diagnostics?.reason).toBe("enrichment_incomplete");
    expect(step.diagnostics?.coverage).toMatchObject({
      ownersRead: N,
      memberCountsStoppedCategory: "forbidden",
    });
    expect(JSON.stringify(step)).not.toContain("SYNTHETIC-RAW");
    // Partial snapshot: no ownerless finding is created or resolved from it.
    expect(await ownerless(ws.id)).toBe(0);
  }, 180_000);

  it("pages owners, reports truncation and unreadable counts per group", async () => {
    const { ws, admin, conn } = await setup();
    tenant({
      owners: (i, req) => {
        if (i !== 7) return null;
        const u = new URL(req.url);
        const page = Number(u.searchParams.get("$skiptoken") ?? "0");
        const next = new URL(req.url);
        next.searchParams.set("$skiptoken", String(page + 1));
        return graphJson(200, { value: [{ id: `o-${page}` }], "@odata.nextLink": next.href });
      },
      count: (i) =>
        i === 8
          ? {
              status: 200,
              headers: new Headers({ "content-type": "text/plain" }),
              body: undefined,
              text: "not a number",
            }
          : null,
    });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    await runOnce(jobId);
    const rows = await groups(conn.id);
    expect(rows.find((r) => r.externalId === gid(7))!.data).toMatchObject({
      ownerStatus: "truncated",
      ownerCount: null,
    });
    expect(rows.find((r) => r.externalId === gid(8))!.data).toMatchObject({
      memberCountStatus: "invalid_count",
      memberCount: null,
      ownerStatus: "ok",
    });
  }, 180_000);

  it("continues after a long Retry-After in the same job and snapshot", async () => {
    const { ws, admin, conn } = await setup();
    tenant({ throttleOnceAt: 4100 });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const first = await runOnce(jobId);
    expect(first.state).toBe("queued");
    await db().update(schema.jobs).set({ runAfter: new Date() }).where(eq(schema.jobs.id, jobId));
    const second = await runOnce(jobId);
    expect(second.state).toBe("succeeded");
    const snaps = await db()
      .select()
      .from(schema.inventorySnapshots)
      .where(eq(schema.inventorySnapshots.jobId, jobId));
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.itemCount).toBe(N);
    expect((await groups(conn.id)).every((r) => r.data.memberCountStatus === "ok")).toBe(true);
  }, 180_000);
});
