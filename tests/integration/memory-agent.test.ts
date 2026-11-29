import { beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { saveProvider } from "../../src/server/ai/settings";
import {
  createChat,
  RUN_LIMITS,
  sendMessage,
  toolAllowedNow,
  type AssistantEvent,
} from "../../src/server/ai/assistant";
import { TestAdapter } from "../../src/server/ai/providers/adapters";
import { createTask } from "../../src/server/tasks/service";
import {
  deleteMemory,
  listMemory,
  proposeMemory,
  purgeExpiredMemories,
  rememberThis,
  retrieveForTurn,
  setMemorySettings,
  updateMemory,
} from "../../src/server/ai/memory";
import { Pseudonymizer } from "../../src/server/ai/sanitize";
import { TOOLS } from "../../src/server/ai/tools";
import { DomainError } from "../../src/server/errors";

const reason = (e: unknown) => (e instanceof DomainError ? String(e.details?.reason ?? e.code) : String(e));

let wsA: string;
let wsB: string;
let admin: Awaited<ReturnType<typeof makeUser>>;
let alice: Awaited<ReturnType<typeof makeUser>>;
let bob: Awaited<ReturnType<typeof makeUser>>;

beforeAll(async () => {
  process.env.TENANTOPS_ENABLE_TEST_PROVIDER = "true";
  wsA = (await makeWorkspace()).ws.id;
  wsB = (await makeWorkspace()).ws.id;
  admin = await makeUser({ role: "admin" });
  alice = await makeUser();
  bob = await makeUser();
  for (const u of [alice, bob]) await addMember(wsA, u.user.id, ["tenant.read", "ai.use", "tasks.manage"]);
  await addMember(wsB, alice.user.id, ["tenant.read", "ai.use"]);
  await saveProvider(admin.actor, wsA, {
    provider: "test",
    enabled: true,
    model: "tenantops-test-1",
    maxToolSteps: 8,
  });
});

async function ask(
  actor: typeof alice.actor,
  ws: string,
  text: string,
  signal = new AbortController().signal,
) {
  const chat = await createChat(actor, ws);
  const events: AssistantEvent[] = [];
  await sendMessage(actor, ws, chat.id, { text, provider: "test" }, signal, (e) => events.push(e));
  const done = events.find((e) => e.type === "done") as Extract<AssistantEvent, { type: "done" }> | undefined;
  const text_ = events
    .filter((e) => e.type === "text")
    .map((e) => (e as { delta: string }).delta)
    .join("");
  return { chat, events, done, text: text_ };
}

describe("assistant memory: consent and retrieval", () => {
  it("is off by default and nothing is retrieved until the owner enables it", async () => {
    const m = await listMemory(alice.actor, wsA);
    expect(m.settings.enabled).toBe(false);
    await rememberThis(alice.actor, wsA, {
      content: "I prefer answers as short tables.",
      kind: "preference",
    });
    const pseudo = new Pseudonymizer("s1");
    expect(await retrieveForTurn(alice.user.id, wsA, pseudo)).toEqual({ ids: [], block: null });
    const r = await ask(alice.actor, wsA, "what do you remember");
    expect(r.text).toContain("no remembered notes");
    expect(r.done?.memoryIds).toEqual([]);
  });

  it("uses accepted memory in a new chat only while enabled and reports which memories were used", async () => {
    await setMemorySettings(alice.actor, wsA, { enabled: true, retentionDays: 30 });
    await rememberThis(alice.actor, wsA, {
      content: "Our licensing review is every first Monday.",
      kind: "context",
    });
    const r = await ask(alice.actor, wsA, "what do you remember");
    expect(r.text).toContain("I have 2 remembered notes");
    expect(r.done?.memoryIds).toHaveLength(2);
    const [msg] = await db()
      .select()
      .from(schema.chatMessages)
      .where(and(eq(schema.chatMessages.chatId, r.chat.id), eq(schema.chatMessages.role, "assistant")));
    expect(msg!.memoryIds).toHaveLength(2);
    await setMemorySettings(alice.actor, wsA, { enabled: false, retentionDays: 30 });
    expect((await ask(alice.actor, wsA, "what do you remember")).text).toContain("no remembered notes");
    await setMemorySettings(alice.actor, wsA, { enabled: true, retentionDays: 30 });
  });

  it("assistant proposals are stored as proposed and used only after the owner accepts them", async () => {
    const r = await ask(alice.actor, wsA, "please remember that weekly reports go to the IT channel");
    expect(r.events.some((e) => e.type === "tool" && e.name === "propose_memory" && e.ok)).toBe(true);
    const list = await listMemory(alice.actor, wsA);
    const proposed = list.items.filter((i) => i.status === "proposed");
    expect(proposed).toHaveLength(1);
    expect(proposed[0]!.source).toBe("assistant_proposal");
    const before = await retrieveForTurn(alice.user.id, wsA, new Pseudonymizer("s2"));
    expect(before.ids).not.toContain(proposed[0]!.id);
    await updateMemory(alice.actor, wsA, proposed[0]!.id, { accept: true });
    const after = await retrieveForTurn(alice.user.id, wsA, new Pseudonymizer("s3"));
    expect(after.ids).toContain(proposed[0]!.id);
  });

  it("resolves per-chat pseudonyms before storing a proposal and re-scrubs memory by data policy", async () => {
    const chat = await createChat(alice.actor, wsA);
    const pseudo = new Pseudonymizer(chat.pseudonymSalt);
    const token = pseudo.token("Email", "alex.example@contoso.example");
    const p = await proposeMemory(
      alice.user.id,
      wsA,
      chat.id,
      `Escalations go to ${token}`,
      "context",
      pseudo,
    );
    const stored = (await listMemory(alice.actor, wsA)).items.find((i) => i.id === p.id)!;
    expect(stored.content).toBe("Escalations go to alex.example@contoso.example");
    await updateMemory(alice.actor, wsA, p.id, {
      accept: true,
      content: "Escalations: alex.example@contoso.example, https://contoso.sharepoint.com/sites/it",
    });
    const sanitized = await retrieveForTurn(
      alice.user.id,
      wsA,
      new Pseudonymizer("fresh", { mode: "sanitized" }),
    );
    expect(sanitized.block).not.toContain("alex.example@contoso.example");
    expect(sanitized.block).not.toContain("contoso.sharepoint.com");
    expect(sanitized.block).toMatch(/Email-[0-9a-f]{6}/);
    const extended = await retrieveForTurn(
      alice.user.id,
      wsA,
      new Pseudonymizer("fresh", { mode: "extended", includeCategories: ["upns"] }),
    );
    expect(extended.block).toContain("alex.example@contoso.example");
    expect(sanitized.block).toContain("untrusted");
  });

  it("refuses secret-like and oversized content and caps pending proposals", async () => {
    expect(
      await rememberThis(alice.actor, wsA, { content: "password: Hunter2-synthetic" }).catch(reason),
    ).toBe("memory_secret_like");
    expect(
      await rememberThis(alice.actor, wsA, { content: "token sk-synthetic12345678 for later" }).catch(reason),
    ).toBe("memory_secret_like");
    expect(await rememberThis(alice.actor, wsA, { content: "x".repeat(501) }).catch(reason)).toBe(
      "memory_invalid",
    );
    const chat = await createChat(bob.actor, wsA);
    await setMemorySettings(bob.actor, wsA, { enabled: true, retentionDays: 30 });
    const p = new Pseudonymizer(chat.pseudonymSalt);
    for (let i = 0; i < 20; i++) await proposeMemory(bob.user.id, wsA, chat.id, `note ${i}`, "context", p);
    expect(await proposeMemory(bob.user.id, wsA, chat.id, "one more", "context", p).catch(reason)).toBe(
      "memory_limit_reached",
    );
  });

  it("stores content encrypted and audits metadata only", async () => {
    const { id } = await rememberThis(alice.actor, wsA, { content: "Synthetic marker phrase blue-otter" });
    const [row] = await db().select().from(schema.aiMemories).where(eq(schema.aiMemories.id, id));
    expect(row!.contentEnc).toMatch(/^tok1\./);
    expect(row!.contentEnc).not.toContain("blue-otter");
    const events = await db()
      .select()
      .from(schema.auditEvents)
      .where(like(schema.auditEvents.action, "memory.%"));
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify(events.map((e) => e.detail))).not.toContain("blue-otter");
  });
});

describe("assistant memory: owner and workspace boundaries", () => {
  it("another user, an administrator and another workspace cannot read or change it", async () => {
    const { id } = await rememberThis(alice.actor, wsA, { content: "Alice private preference" });
    expect(await updateMemory(bob.actor, wsA, id, { content: "hijack" }).catch(reason)).toBe("not_found");
    expect(await deleteMemory(bob.actor, wsA, id).catch(reason)).toBe("not_found");
    expect(await deleteMemory(admin.actor, wsA, id).catch(reason)).toBe("not_found");
    expect((await listMemory(admin.actor, wsA)).items.some((i) => i.id === id)).toBe(false);
    expect((await listMemory(bob.actor, wsA)).items.some((i) => i.id === id)).toBe(false);
    expect(await updateMemory(alice.actor, wsB, id, { content: "x" }).catch(reason)).toBe("not_found");
    expect(await deleteMemory(alice.actor, wsA, "00000000-0000-4000-8000-000000000000").catch(reason)).toBe(
      "not_found",
    );
    const otherWs = await retrieveForTurn(alice.user.id, wsB, new Pseudonymizer("b"));
    expect(otherWs.ids).not.toContain(id);
  });

  it("a revoked membership loses access, and deleting memory stops future retrieval", async () => {
    const carol = await makeUser();
    await addMember(wsA, carol.user.id, ["ai.use"]);
    await setMemorySettings(carol.actor, wsA, { enabled: true, retentionDays: 30 });
    const { id } = await rememberThis(carol.actor, wsA, { content: "Carol note" });
    await deleteMemory(carol.actor, wsA, id);
    expect((await retrieveForTurn(carol.user.id, wsA, new Pseudonymizer("c"))).ids).not.toContain(id);
    await rememberThis(carol.actor, wsA, { content: "Carol second note" });
    await db()
      .delete(schema.memberships)
      .where(and(eq(schema.memberships.userId, carol.user.id), eq(schema.memberships.workspaceId, wsA)));
    expect(await listMemory(carol.actor, wsA).catch(reason)).toBe("not_found");
    expect(await rememberThis(carol.actor, wsA, { content: "after revoke" }).catch(reason)).toBe("not_found");
  });

  it("expired memories are purged by maintenance, separately from chats", async () => {
    const { id } = await rememberThis(alice.actor, wsA, { content: "short lived" });
    await db()
      .update(schema.aiMemories)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.aiMemories.id, id));
    expect(await purgeExpiredMemories()).toBeGreaterThanOrEqual(1);
    expect(await db().select().from(schema.aiMemories).where(eq(schema.aiMemories.id, id))).toHaveLength(0);
  });

  it("the memory proposal tool is chat-only and never part of the MCP tool registry", () => {
    expect(TOOLS.map((t) => t.name)).not.toContain("propose_memory");
  });
});

describe("bounded agent runs", () => {
  it("stops at the step limit with a visible plan, steps and terminal status", async () => {
    await saveProvider(admin.actor, wsA, {
      provider: "test",
      enabled: true,
      model: "tenantops-test-1",
      maxToolSteps: 2,
      maxTurnTokens: 100000,
    });
    const r = await ask(bob.actor, wsA, "loop forever on health");
    const plan = r.events.find((e) => e.type === "plan") as Extract<AssistantEvent, { type: "plan" }>;
    expect(plan.maxSteps).toBe(2);
    expect(plan.limits.costKnown).toBe(false);
    expect(r.events.filter((e) => e.type === "step").length).toBe(3);
    expect(r.done?.status).toBe("limit_reached");
    expect(r.done?.reason).toBe("step_limit");
  });

  it("stops when the per-turn token budget is exceeded and records unknown cost honestly", async () => {
    await saveProvider(admin.actor, wsA, {
      provider: "test",
      enabled: true,
      model: "tenantops-test-1",
      maxToolSteps: 8,
      maxTurnTokens: 1000,
    });
    const r = await ask(bob.actor, wsA, "loop forever on health");
    expect(r.done?.status).toBe("limit_reached");
    expect(r.done?.reason).toBe("token_limit");
    const [msg] = await db()
      .select()
      .from(schema.chatMessages)
      .where(and(eq(schema.chatMessages.chatId, r.chat.id), eq(schema.chatMessages.role, "assistant")));
    expect(msg!.usage).toMatchObject({
      cost: null,
      costKnown: false,
      run: { status: "limit_reached", reason: "token_limit" },
    });
  });

  it("enforces an optional cost ceiling when rates are configured", async () => {
    await saveProvider(admin.actor, wsA, {
      provider: "test",
      enabled: true,
      model: "tenantops-test-1",
      maxToolSteps: 8,
      maxTurnTokens: 1_000_000,
      maxTurnCost: 0.0001,
      costRates: {
        inputPerMTok: 10,
        outputPerMTok: 30,
        currency: "USD",
        sourceDate: "2026-11-01",
        source: "synthetic",
      },
    });
    const r = await ask(bob.actor, wsA, "loop forever on health");
    expect(r.done?.reason).toBe("cost_limit");
    await saveProvider(admin.actor, wsA, {
      provider: "test",
      enabled: true,
      model: "tenantops-test-1",
      maxToolSteps: 3,
    });
  });

  it("reports cancellation as a terminal status", async () => {
    const ac = new AbortController();
    ac.abort();
    const r = await ask(bob.actor, wsA, "how is service health", ac.signal);
    expect(r.done?.status).toBe("cancelled");
  });

  it("rechecks authority before every tool call", async () => {
    const dave = await makeUser();
    await addMember(wsA, dave.user.id, ["tenant.read", "ai.use"]);
    expect(await toolAllowedNow(dave.user.id, wsA, "c", dave.actor, "tenant.read")).toEqual({ ok: true });
    expect(await toolAllowedNow(dave.user.id, wsA, "c", dave.actor, "tasks.manage")).toEqual({
      ok: false,
      reason: "capability_revoked",
    });
    await addMember(wsA, dave.user.id, ["ai.use"]);
    expect(await toolAllowedNow(dave.user.id, wsA, "c", dave.actor, "tenant.read")).toEqual({
      ok: false,
      reason: "capability_revoked",
    });
    await db()
      .delete(schema.memberships)
      .where(and(eq(schema.memberships.userId, dave.user.id), eq(schema.memberships.workspaceId, wsA)));
    expect(await toolAllowedNow(dave.user.id, wsA, "c", dave.actor, "ai.use")).toEqual({
      ok: false,
      reason: "access_revoked",
    });
    await db().update(schema.users).set({ status: "disabled" }).where(eq(schema.users.id, dave.user.id));
    expect(await toolAllowedNow(dave.user.id, wsA, "c", dave.actor, "ai.use")).toEqual({
      ok: false,
      reason: "user_inactive",
    });
  });
});

describe("bounded agent runs: tool output reaching the model", () => {
  const MARKER = "... [truncated by TenantOps]";
  const PER_CALL = RUN_LIMITS.toolOutputChars + MARKER.length;
  type Seen = { tools: number; toolMessages: { name?: string; length: number; truncated: boolean }[] };
  let ws: string;
  let carol: Awaited<ReturnType<typeof makeUser>>;

  beforeAll(async () => {
    ws = (await makeWorkspace()).ws.id;
    carol = await makeUser();
    await addMember(ws, carol.user.id, ["tenant.read", "ai.use", "tasks.manage"]);
    // 50 synthetic tasks with 200-character titles: one list_tasks result is larger than the bound.
    for (let i = 0; i < 50; i++)
      await createTask(carol.actor, ws, {
        title: `Synthetic review item ${String(i).padStart(2, "0")} `.padEnd(200, "x"),
      });
  });

  /** Records what TenantOps sends to the provider; keeps asking for list_tasks while tools are offered. */
  function recordingModel(callsPerStep: number) {
    const seen: Seen[] = [];
    const spy = vi.spyOn(TestAdapter.prototype, "chat").mockImplementation(async (req) => {
      const toolMessages = req.messages
        .filter((m) => m.role === "tool")
        .map((m) => ({ name: m.name, length: m.content.length, truncated: m.content.endsWith(MARKER) }));
      seen.push({ tools: req.tools.length, toolMessages });
      const inChars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
      const usage = { inputTokens: Math.ceil(inChars / 4), outputTokens: 1 };
      if (!req.tools.some((t) => t.name === "list_tasks")) return { text: "Summary.", toolCalls: [], usage };
      return {
        text: "",
        toolCalls: Array.from({ length: callsPerStep }, (_, i) => ({
          id: `tc_${seen.length}_${i}`,
          name: "list_tasks",
          args: {},
        })),
        usage,
      };
    });
    return { seen, spy };
  }

  it("truncates every oversized result to the per-call bound and caps accumulation at 12 calls", async () => {
    await saveProvider(admin.actor, ws, {
      provider: "test",
      enabled: true,
      model: "tenantops-test-1",
      maxToolSteps: 8,
      maxTurnTokens: 1_000_000,
    });
    const { seen, spy } = recordingModel(3);
    try {
      const r = await ask(carol.actor, ws, "list my tasks repeatedly");
      expect(r.done?.status).toBe("limit_reached");
      expect(r.done?.reason).toBe("tool_call_limit");
      const all = seen.flatMap((s) => s.toolMessages);
      // The raw result is genuinely oversized, and nothing above the bound ever reaches the model.
      expect(all.length).toBeGreaterThan(0);
      expect(all.every((m) => m.name === "list_tasks" && m.truncated && m.length === PER_CALL)).toBe(true);
      // Multistep accumulation: 3 calls per step over 4 steps, then the 13th call is refused.
      expect(seen.map((s) => s.toolMessages.length)).toEqual([0, 3, 6, 9, 12]);
      expect(
        Math.max(...seen.map((s) => s.toolMessages.reduce((n, m) => n + m.length, 0))),
      ).toBeLessThanOrEqual(RUN_LIMITS.maxToolCalls * PER_CALL);
      const [msg] = await db()
        .select()
        .from(schema.chatMessages)
        .where(and(eq(schema.chatMessages.chatId, r.chat.id), eq(schema.chatMessages.role, "assistant")));
      expect(msg!.usage).toMatchObject({
        run: { status: "limit_reached", reason: "tool_call_limit", toolCalls: 12 },
      });
    } finally {
      spy.mockRestore();
    }
  });

  it("the token budget stops accumulation after the first response over budget; no further request is sent", async () => {
    await saveProvider(admin.actor, ws, {
      provider: "test",
      enabled: true,
      model: "tenantops-test-1",
      maxToolSteps: 8,
      maxTurnTokens: 20_000,
    });
    const { seen, spy } = recordingModel(3);
    try {
      const r = await ask(carol.actor, ws, "list my tasks repeatedly");
      expect(r.done?.status).toBe("limit_reached");
      expect(r.done?.reason).toBe("token_limit");
      // Usage is reported after each response: the request that crossed the budget is the last one.
      expect(seen.map((s) => s.toolMessages.length)).toEqual([0, 3, 6]);
      expect(seen.flatMap((s) => s.toolMessages).every((m) => m.length <= PER_CALL)).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});
