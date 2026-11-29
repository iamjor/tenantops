import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { resetConfigForTests } from "../../src/server/config";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { createSession } from "../../src/server/auth/sessions";
import { runJobsInline } from "../../src/server/jobs/inline";
import {
  acknowledgeRun,
  automationOverview,
  CONTRACT,
  enqueueScheduledAutomations,
  nextSlot,
  requestRun,
  saveBinding,
  saveConnection,
  setBindingStatus,
  testConnection,
  validateRunInput,
} from "../../src/server/automation/service";
import { guardedRequest, isPrivateAddress, OutboundError } from "../../src/server/automation/outbound";
import { DomainError } from "../../src/server/errors";

const reason = (e: unknown) =>
  e instanceof DomainError
    ? String(e.details?.reason ?? e.code)
    : e instanceof OutboundError
      ? e.code
      : String(e);
const SECRET = "synthetic-webhook-secret-0123456789";

type Hit = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
const hits: Hit[] = [];
let server: http.Server;
let origin: string;
let closedOrigin: string;

function mockN8n(req: http.IncomingMessage, res: http.ServerResponse, body: string) {
  hits.push({ method: req.method!, url: req.url!, headers: req.headers, body });
  const json = (status: number, data: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  };
  if (req.method === "GET" && req.url === "/healthz") return json(200, { status: "ok" });
  if (req.headers["x-tenantops-token"] !== SECRET)
    return json(403, { message: "Authorization data is wrong!" });
  const parsed = body
    ? (JSON.parse(body) as { runId: string; input: Record<string, unknown> })
    : { runId: "", input: {} };
  const path = req.url!.replace(/^\/webhook\//, "");
  const done = (result: unknown) =>
    json(200, { contract: CONTRACT, runId: parsed.runId, status: "completed", result });
  switch (path) {
    case "summary-ok":
      return done({
        summary: `Synthetic summary for ${String(parsed.input.period ?? "week")}`,
        items: [{ title: "Item 1" }],
      });
    case "tasks-ok":
      return done({
        tasks: [{ title: "Review synthetic guest", priority: "high" }, { title: "Check synthetic license" }],
      });
    case "started":
      return json(200, { message: "Workflow got started" });
    case "slow":
      return setTimeout(() => done({ summary: "too late" }), 8000);
    case "error":
      return json(500, { message: "Error in workflow" });
    case "redirect":
      res.writeHead(302, { location: `${origin}/webhook/summary-ok` });
      return res.end();
    case "big":
      return done({ summary: "x".repeat(70 * 1024) });
    case "wrong-run":
      return json(200, {
        contract: CONTRACT,
        runId: randomUUID(),
        status: "completed",
        result: { summary: "other run" },
      });
    default:
      return json(404, { message: "The requested webhook is not registered." });
  }
}

let ws: string;
let admin: Awaited<ReturnType<typeof makeUser>>;
let runner: Awaited<ReturnType<typeof makeUser>>;
let viewer: Awaited<ReturnType<typeof makeUser>>;
let connId: string;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => mockN8n(req, res, b));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const tmp = http.createServer();
  await new Promise<void>((r) => tmp.listen(0, "127.0.0.1", r));
  closedOrigin = `http://127.0.0.1:${(tmp.address() as AddressInfo).port}`;
  await new Promise<void>((r) => tmp.close(() => r()));
  process.env.AUTOMATION_PRIVATE_ORIGINS = `${origin},${closedOrigin}`;
  process.env.AUTOMATION_ALLOWED_ORIGINS = "https://n8n.example.com";
  resetConfigForTests();
  ws = (await makeWorkspace()).ws.id;
  admin = await makeUser({ role: "admin" });
  runner = await makeUser();
  viewer = await makeUser();
  await addMember(ws, runner.user.id, ["tenant.read", "automations.run", "tasks.manage"]);
  await addMember(ws, viewer.user.id, ["tenant.read"]);
  connId = (
    await saveConnection(admin.actor, ws, {
      name: "Synthetic n8n",
      baseUrl: origin,
      authHeaderName: "X-TenantOps-Token",
      authSecret: SECRET,
    })
  ).id;
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  delete process.env.AUTOMATION_PRIVATE_ORIGINS;
  delete process.env.AUTOMATION_ALLOWED_ORIGINS;
  resetConfigForTests();
});

async function binding(path: string, extra: Record<string, unknown> = {}) {
  const { id } = await saveBinding(admin.actor, ws, {
    connectionId: connId,
    name: `Binding ${path} ${randomUUID().slice(0, 4)}`,
    kind: "report",
    webhookPath: path,
    timeoutSeconds: 5,
    ...extra,
  });
  await setBindingStatus(admin.actor, ws, id, { status: "active" });
  return id;
}
async function runAndWait(bindingId: string, input: Record<string, unknown> = {}, actor = runner.actor) {
  const r = await requestRun(actor, ws, bindingId, { input, requestKey: randomUUID() });
  await runJobsInline([r.jobId]);
  const [run] = await db().select().from(schema.automationRuns).where(eq(schema.automationRuns.id, r.runId));
  return run!;
}
const hitsFor = (path: string) => hits.filter((h) => h.url === `/webhook/${path}`);

describe("outbound policy", () => {
  it("accepts only allowlisted origins; public origins need https", async () => {
    const base = { name: "x", authHeaderName: "X-TenantOps-Token" };
    expect(
      await saveConnection(admin.actor, ws, { ...base, baseUrl: "https://evil.example" }).catch(reason),
    ).toBe("origin_not_allowed");
    expect(
      await saveConnection(admin.actor, ws, { ...base, baseUrl: "http://n8n.example.com" }).catch(reason),
    ).toBe("origin_not_allowed");
    expect(
      await saveConnection(admin.actor, ws, { ...base, baseUrl: "http://169.254.169.254" }).catch(reason),
    ).toBe("origin_not_allowed");
    expect(
      await saveConnection(admin.actor, ws, {
        ...base,
        name: "pub",
        baseUrl: "https://n8n.example.com/",
      }).catch(reason),
    ).toMatchObject({ id: expect.any(String) });
  });

  it("refuses private addresses for public origins, including names that resolve to them", async () => {
    expect(
      isPrivateAddress("10.1.2.3") && isPrivateAddress("::1") && isPrivateAddress("::ffff:192.168.1.1"),
    ).toBe(true);
    expect(isPrivateAddress("20.190.128.1")).toBe(false);
    const port = new URL(origin).port;
    const literal = await guardedRequest({
      url: `${origin}/healthz`,
      method: "GET",
      timeoutMs: 2000,
      maxBytes: 1024,
      allowPrivate: false,
    }).catch((e) => e);
    expect(literal).toMatchObject({ code: "resolved_private_address", sent: false });
    const named = await guardedRequest({
      url: `http://localhost:${port}/healthz`,
      method: "GET",
      timeoutMs: 2000,
      maxBytes: 1024,
      allowPrivate: false,
    }).catch((e) => e);
    expect(named).toMatchObject({ code: "resolved_private_address", sent: false });
  });

  it("never follows redirects", async () => {
    const before = hitsFor("summary-ok").length;
    const id = await binding("redirect");
    const run = await runAndWait(id);
    expect(run.state).toBe("uncertain");
    expect(run.errorCode).toBe("unexpected_status");
    expect(hitsFor("summary-ok").length).toBe(before);
  });
});

describe("connections", () => {
  it("connection test is read-only and never sends the webhook secret", async () => {
    const r = await testConnection(admin.actor, ws, connId);
    expect(r).toEqual({ ok: true, result: "reachable" });
    const h = hits.filter((x) => x.url === "/healthz").pop()!;
    expect(h.method).toBe("GET");
    expect(h.headers["x-tenantops-token"]).toBeUndefined();
    expect(hits.some((x) => x.url.startsWith("/webhook/") && x.method === "GET")).toBe(false);
  });

  it("stores the secret encrypted and never returns it", async () => {
    const view = JSON.stringify(await automationOverview(admin.actor, ws));
    expect(view).not.toContain(SECRET);
    const [row] = await db()
      .select()
      .from(schema.automationConnections)
      .where(eq(schema.automationConnections.id, connId));
    expect(row!.authSecretEnc).toMatch(/^tok1\./);
  });

  it("only privileged administrators manage connections; runs need automations.run and reauthentication", async () => {
    expect(
      await saveConnection(runner.actor, ws, { name: "r", baseUrl: origin, authHeaderName: "X-A" }).catch(
        reason,
      ),
    ).toBe("admin_required");
    const id = await binding("summary-ok");
    expect(await requestRun(viewer.actor, ws, id, { requestKey: randomUUID() }).catch(reason)).toMatch(
      /^missing_capability/,
    );
    const { session } = await createSession({
      userId: runner.user.id,
      state: "active",
      authMethod: "password+totp",
    });
    expect(
      await requestRun({ ...runner.actor, session }, ws, id, { requestKey: randomUUID() }).catch(reason),
    ).toBe("reauth_required");
    expect(await automationOverview(viewer.actor, ws).catch(reason)).toBe("capability_required");
  });
});

describe("runs", () => {
  it("new bindings are paused; test runs work while paused; manual runs need an active binding", async () => {
    const { id } = await saveBinding(admin.actor, ws, {
      connectionId: connId,
      name: "Paused one",
      kind: "report",
      webhookPath: "summary-ok",
      timeoutSeconds: 5,
    });
    const [b] = await db()
      .select()
      .from(schema.automationBindings)
      .where(eq(schema.automationBindings.id, id));
    expect(b!.status).toBe("paused");
    expect(b!.scheduleNextAt).toBeNull();
    expect(await requestRun(runner.actor, ws, id, { requestKey: randomUUID() }).catch(reason)).toBe(
      "automation_not_active",
    );
    const t = await requestRun(runner.actor, ws, id, { requestKey: randomUUID(), test: true });
    await runJobsInline([t.jobId]);
    const [run] = await db()
      .select()
      .from(schema.automationRuns)
      .where(eq(schema.automationRuns.id, t.runId));
    expect(run!.state).toBe("completed");
    expect(JSON.parse(hitsFor("summary-ok").pop()!.body).test).toBe(true);
  });

  it("completes only with a contract response and sends correlation and idempotency headers", async () => {
    const id = await binding("summary-ok", {
      inputFields: [
        { name: "period", label: "Period", type: "enum", required: true, options: ["week", "month"] },
      ],
    });
    expect(
      await requestRun(runner.actor, ws, id, { input: { period: "year" }, requestKey: randomUUID() }).catch(
        reason,
      ),
    ).toBe("invalid_input");
    expect(
      await requestRun(runner.actor, ws, id, { input: {}, requestKey: randomUUID() }).catch(reason),
    ).toBe("input_required");
    expect(
      await requestRun(runner.actor, ws, id, {
        input: { period: "week", url: "https://x" },
        requestKey: randomUUID(),
      }).catch(reason),
    ).toBe("unknown_input_field");
    const n = hitsFor("summary-ok").length;
    const run = await runAndWait(id, { period: "month" });
    expect(run.state).toBe("completed");
    expect(run.output).toMatchObject({ summary: "Synthetic summary for month" });
    expect(hitsFor("summary-ok").length).toBe(n + 1);
    const h = hitsFor("summary-ok").pop()!;
    expect(h.headers["x-tenantops-correlation-id"]).toBe(run.correlationId);
    expect(h.headers["idempotency-key"]).toBe(run.idempotencyKey);
    expect(JSON.parse(h.body)).toMatchObject({
      contract: CONTRACT,
      runId: run.id,
      input: { period: "month" },
    });
  });

  it("a repeated request key is refused and only one run per binding is active", async () => {
    const id = await binding("summary-ok");
    const key = randomUUID();
    const first = await requestRun(runner.actor, ws, id, { requestKey: key });
    expect(await requestRun(runner.actor, ws, id, { requestKey: key }).catch(reason)).toBe(
      "duplicate_submission",
    );
    expect(await requestRun(runner.actor, ws, id, { requestKey: randomUUID() }).catch(reason)).toBe(
      "scope_busy",
    );
    await runJobsInline([first.jobId]);
  });

  it("'Workflow got started' and a timeout are uncertain, not success, and are never retried", async () => {
    const started = await runAndWait(await binding("started"));
    expect(started.state).toBe("uncertain");
    expect(started.errorCode).toBe("no_completion_evidence");
    expect(await acknowledgeRun(runner.actor, ws, started.id)).toEqual({ ok: true });
    const before = hitsFor("slow").length;
    const slow = await runAndWait(await binding("slow", { idempotent: true }));
    expect(slow.state).toBe("uncertain");
    expect(slow.errorCode).toBe("timeout");
    expect(slow.attempts).toBe(1);
    expect(hitsFor("slow").length).toBe(before + 1);
  }, 30_000);

  it("errors, mismatched runs and oversized answers are classified honestly", async () => {
    expect((await runAndWait(await binding("error"))).errorCode).toBe("workflow_error_reported");
    const mismatch = await runAndWait(await binding("wrong-run"));
    expect([mismatch.state, mismatch.errorCode]).toEqual(["uncertain", "contract_run_mismatch"]);
    const big = await runAndWait(await binding("big"));
    expect([big.state, big.errorCode]).toEqual(["uncertain", "response_too_large"]);
    expect((await runAndWait(await binding("missing-path"))).errorCode).toBe("webhook_not_found");
  });

  it("retries once only when nothing was sent and the binding is idempotent", async () => {
    const c2 = (
      await saveConnection(admin.actor, ws, {
        name: "Closed",
        baseUrl: closedOrigin,
        authHeaderName: "X-TenantOps-Token",
        authSecret: SECRET,
      })
    ).id;
    const mk = async (idem: boolean) => {
      const { id } = await saveBinding(admin.actor, ws, {
        connectionId: c2,
        name: `closed ${idem}`,
        kind: "report",
        webhookPath: `p${idem}`,
        idempotent: idem,
        timeoutSeconds: 5,
      });
      await setBindingStatus(admin.actor, ws, id, { status: "active" });
      return id;
    };
    const idem = await runAndWait(await mk(true));
    expect([idem.state, idem.errorCode, idem.attempts]).toEqual([
      "failed",
      "not_delivered_connect_failed",
      2,
    ]);
    const once = await runAndWait(await mk(false));
    expect([once.state, once.attempts]).toEqual(["failed", 1]);
  }, 30_000);

  it("task workflows create bounded private tasks only under the initiator's own capability", async () => {
    const id = await binding("tasks-ok", { kind: "tasks" });
    const run = await runAndWait(id);
    expect(run.state).toBe("completed");
    const ids = (run.output as { createdTaskIds: string[] }).createdTaskIds;
    expect(ids).toHaveLength(2);
    const tasks = await db().select().from(schema.tasks).where(eq(schema.tasks.ownerId, runner.user.id));
    expect(tasks.filter((t) => ids.includes(t.id)).every((t) => t.visibility === "private")).toBe(true);
    const erin = await makeUser();
    await addMember(ws, erin.user.id, ["automations.run"]);
    const denied = await runAndWait(id, {}, erin.actor);
    expect(denied.state).toBe("failed");
    expect(denied.errorCode).toMatch(/^tasks_/);
  });

  it("a disabled or revoked initiator cannot dispatch, even for an already queued run", async () => {
    const frank = await makeUser();
    await addMember(ws, frank.user.id, ["automations.run"]);
    const id = await binding("summary-ok");
    const r = await requestRun(frank.actor, ws, id, { requestKey: randomUUID() });
    await db().update(schema.users).set({ status: "disabled" }).where(eq(schema.users.id, frank.user.id));
    const n = hitsFor("summary-ok").length;
    await runJobsInline([r.jobId]);
    const [run] = await db()
      .select()
      .from(schema.automationRuns)
      .where(eq(schema.automationRuns.id, r.runId));
    expect(run!.state).toBe("refused");
    expect(run!.errorCode).toBe("authority_actor_disabled");
    expect(hitsFor("summary-ok").length).toBe(n);
  });
});

describe("schedules", () => {
  it("computes slots in the workspace time zone across DST changes", () => {
    const tz = "Europe/Berlin";
    // 29 March 2026: 02:30 does not exist in Berlin; the run moves to 03:30 local (01:30 UTC).
    const gap = nextSlot(
      { enabled: true, mode: "daily", time: "02:30" },
      tz,
      new Date("2026-03-28T23:00:00Z"),
    );
    expect(gap.toISOString()).toBe("2026-03-29T01:30:00.000Z");
    // 25 October 2026: 02:30 happens twice; the first occurrence (CEST, 00:30 UTC) is used.
    const amb = nextSlot(
      { enabled: true, mode: "daily", time: "02:30" },
      tz,
      new Date("2026-10-24T23:00:00Z"),
    );
    expect(amb.toISOString()).toBe("2026-10-25T00:30:00.000Z");
    const iv = nextSlot(
      { enabled: true, mode: "interval", intervalHours: 6 },
      tz,
      new Date("2026-11-21T10:00:00Z"),
      new Date("2026-11-21T06:00:00Z"),
    );
    expect(iv.toISOString()).toBe("2026-11-21T12:00:00.000Z");
  });

  it("dispatches a due slot once, skips missed slots and never runs paused bindings or required-input bindings", async () => {
    expect(
      await saveBinding(admin.actor, ws, {
        connectionId: connId,
        name: "Needs input",
        kind: "report",
        webhookPath: "summary-ok-2",
        inputFields: [{ name: "x", label: "X", type: "string", required: true }],
        schedule: { enabled: true, mode: "interval", intervalHours: 1 },
      }).catch(reason),
    ).toBe("schedule_requires_optional_inputs");
    const id = await binding("summary-ok", {
      schedule: { enabled: true, mode: "interval", intervalHours: 1 },
    });
    const [b] = await db()
      .select()
      .from(schema.automationBindings)
      .where(eq(schema.automationBindings.id, id));
    expect(b!.scheduleNextAt).not.toBeNull();
    const slot = new Date(Date.now() - 60_000);
    await db()
      .update(schema.automationBindings)
      .set({ scheduleNextAt: slot })
      .where(eq(schema.automationBindings.id, id));
    expect(await enqueueScheduledAutomations()).toBeGreaterThanOrEqual(1);
    expect(await enqueueScheduledAutomations()).toBe(0);
    const runs = await db()
      .select()
      .from(schema.automationRuns)
      .where(and(eq(schema.automationRuns.bindingId, id), eq(schema.automationRuns.trigger, "schedule")));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.initiatorId).toBe(admin.user.id);
    await runJobsInline([runs[0]!.jobId!]);
    await db()
      .update(schema.automationBindings)
      .set({ scheduleNextAt: new Date(Date.now() - 3_600_000) })
      .where(eq(schema.automationBindings.id, id));
    await enqueueScheduledAutomations();
    expect(
      await db()
        .select()
        .from(schema.automationRuns)
        .where(and(eq(schema.automationRuns.bindingId, id), eq(schema.automationRuns.trigger, "schedule"))),
    ).toHaveLength(1);
    await setBindingStatus(admin.actor, ws, id, { status: "paused" });
    await db()
      .update(schema.automationBindings)
      .set({ scheduleNextAt: new Date(Date.now() - 1000) })
      .where(eq(schema.automationBindings.id, id));
    await enqueueScheduledAutomations();
    expect(
      await db()
        .select()
        .from(schema.automationRuns)
        .where(and(eq(schema.automationRuns.bindingId, id), eq(schema.automationRuns.trigger, "schedule"))),
    ).toHaveLength(1);
  });

  it("validates typed input without coercing unknown fields", () => {
    expect(
      validateRunInput([{ name: "n", label: "N", type: "number", required: false, min: 1, max: 5 }], {
        n: "3",
      }),
    ).toEqual({ n: 3 });
    expect(() =>
      validateRunInput([{ name: "n", label: "N", type: "number", required: false, max: 5 }], { n: 9 }),
    ).toThrow();
  });
});

describe("workspace concurrency cap", () => {
  async function capWorkspace() {
    const w = (await makeWorkspace()).ws.id;
    const c = (
      await saveConnection(admin.actor, w, {
        name: "Cap n8n",
        baseUrl: origin,
        authHeaderName: "X-TenantOps-Token",
        authSecret: SECRET,
      })
    ).id;
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const { id } = await saveBinding(admin.actor, w, {
        connectionId: c,
        name: `Cap ${i}`,
        kind: "report",
        webhookPath: "summary-ok",
        timeoutSeconds: 5,
      });
      await setBindingStatus(admin.actor, w, id, { status: "active" });
      ids.push(id);
    }
    return { w, ids };
  }
  const start = (w: string, id: string) => requestRun(admin.actor, w, id, { requestKey: randomUUID() });
  const active = async (w: string) =>
    (await db().select().from(schema.automationRuns).where(eq(schema.automationRuns.workspaceId, w))).filter(
      (r) => r.state === "queued" || r.state === "dispatching",
    ).length;

  it("concurrent requests never exceed 3 active runs, other workspaces are isolated, a settled run frees capacity", async () => {
    const a = await capWorkspace();
    const b = await capWorkspace();
    // Five different bindings (no shared scope key) admitted at the same time.
    const results = await Promise.allSettled(a.ids.map((id) => start(a.w, id)));
    const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<
      Awaited<ReturnType<typeof start>>
    >[];
    const refused = results.filter((r) => r.status === "rejected").map((r) => reason(r.reason));
    expect(ok).toHaveLength(3);
    expect(refused).toEqual(["automation_concurrency_limit", "automation_concurrency_limit"]);
    expect(await active(a.w)).toBe(3);

    // Workspace B has its own budget while A is full.
    const rb = await Promise.allSettled(b.ids.slice(0, 3).map((id) => start(b.w, id)));
    expect(rb.every((r) => r.status === "fulfilled")).toBe(true);
    expect(await active(b.w)).toBe(3);

    // Still full: a sequential attempt on an idle binding in A is refused.
    const busy = new Set(ok.map((r) => r.value.runId));
    const runs = await db()
      .select()
      .from(schema.automationRuns)
      .where(eq(schema.automationRuns.workspaceId, a.w));
    const idle = a.ids.find((id) => !runs.some((r) => r.bindingId === id && busy.has(r.id)))!;
    expect(await start(a.w, idle).catch(reason)).toBe("automation_concurrency_limit");

    // Settle one run; capacity is released for exactly one more.
    await runJobsInline([ok[0]!.value.jobId]);
    const [settled] = await db()
      .select()
      .from(schema.automationRuns)
      .where(eq(schema.automationRuns.id, ok[0]!.value.runId));
    expect(settled!.state).toBe("completed");
    expect(await start(a.w, idle)).toMatchObject({ runId: expect.any(String) });
    expect(await active(a.w)).toBe(3);

    const all = await db().select().from(schema.automationRuns);
    await runJobsInline(all.filter((r) => [a.w, b.w].includes(r.workspaceId)).map((r) => r.jobId!));
    expect(await active(a.w)).toBe(0);
    expect(await active(b.w)).toBe(0);
  }, 30_000);
});

describe("scheduled dispatch re-checks the owner", () => {
  async function scheduledRunFor(owner: Awaited<ReturnType<typeof makeUser>>, path: string) {
    const { id } = await saveBinding(owner.actor, ws, {
      connectionId: connId,
      name: `Owned schedule ${randomUUID().slice(0, 6)}`,
      kind: "report",
      webhookPath: path,
      timeoutSeconds: 5,
      schedule: { enabled: true, mode: "interval", intervalHours: 1 },
    });
    await setBindingStatus(owner.actor, ws, id, { status: "active" });
    await db()
      .update(schema.automationBindings)
      .set({ scheduleNextAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.automationBindings.id, id));
    await enqueueScheduledAutomations();
    const runs = await db()
      .select()
      .from(schema.automationRuns)
      .where(and(eq(schema.automationRuns.bindingId, id), eq(schema.automationRuns.trigger, "schedule")));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.initiatorId).toBe(owner.user.id);
    expect(runs[0]!.state).toBe("queued");
    return runs[0]!;
  }
  async function dispatch(run: { id: string; jobId: string | null }) {
    await runJobsInline([run.jobId!]);
    const [after] = await db()
      .select()
      .from(schema.automationRuns)
      .where(eq(schema.automationRuns.id, run.id));
    const [job] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, run.jobId!));
    return { after: after!, job: job! };
  }

  it("an owner disabled after queueing: nothing is sent and the run is refused", async () => {
    const owner = await makeUser({ role: "admin" });
    const run = await scheduledRunFor(owner, "owner-disabled");
    await db().update(schema.users).set({ status: "disabled" }).where(eq(schema.users.id, owner.user.id));
    const { after, job } = await dispatch(run);
    expect(hitsFor("owner-disabled")).toHaveLength(0);
    expect([after.state, after.errorCode]).toEqual(["refused", "authority_actor_disabled"]);
    expect(job.state).toBe("failed");
  });

  it("an owner who lost administrator rights and has no membership: nothing is sent and the run is refused", async () => {
    const owner = await makeUser({ role: "admin" });
    const run = await scheduledRunFor(owner, "owner-demoted");
    await db().update(schema.users).set({ role: "standard" }).where(eq(schema.users.id, owner.user.id));
    const { after } = await dispatch(run);
    expect(hitsFor("owner-demoted")).toHaveLength(0);
    expect([after.state, after.errorCode]).toEqual(["refused", "authority_membership_removed"]);
  });

  it("an owner whose automations.run capability was removed: nothing is sent and the run is refused", async () => {
    const owner = await makeUser({ role: "admin" });
    const run = await scheduledRunFor(owner, "owner-capability");
    await db().update(schema.users).set({ role: "standard" }).where(eq(schema.users.id, owner.user.id));
    await addMember(ws, owner.user.id, ["tenant.read"]);
    const { after } = await dispatch(run);
    expect(hitsFor("owner-capability")).toHaveLength(0);
    expect([after.state, after.errorCode]).toEqual([
      "refused",
      "authority_capability_removed:automations.run",
    ]);
  });
});
