import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { db, schema } from "../../src/server/db/client";
import { resetConfigForTests } from "../../src/server/config";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { loadDemoData } from "../../src/server/demo/load";
import { createTask, getTask, listTasks, updateTask } from "../../src/server/tasks/service";
import { listInventory } from "../../src/server/inventory/store";
import { getJobDetail, listJobs } from "../../src/server/jobs/queue";
import { listProviders, saveProvider } from "../../src/server/ai/settings";
import { createChat, getChat, sendMessage, type AssistantEvent } from "../../src/server/ai/assistant";
import { createMcpClient, revokeMcpClient } from "../../src/server/mcp/tokens";
import { handleMcp, resourceUrl } from "../../src/server/mcp/server";
import { DomainError } from "../../src/server/errors";

const reason = (e: unknown) => (e instanceof DomainError ? String(e.details?.reason ?? e.code) : String(e));

let wsA: string;
let wsB: string;
let admin: Awaited<ReturnType<typeof makeUser>>;
let alice: Awaited<ReturnType<typeof makeUser>>;
let bob: Awaited<ReturnType<typeof makeUser>>;

beforeAll(async () => {
  process.env.TENANTOPS_ENABLE_TEST_PROVIDER = "true";
  resetConfigForTests();
  admin = await makeUser({ role: "admin" });
  alice = await makeUser();
  bob = await makeUser();
  wsA = (await makeWorkspace("demo")).ws.id;
  wsB = (await makeWorkspace("demo")).ws.id;
  await loadDemoData(wsA, { inline: true });
  await addMember(wsA, alice.user.id, [
    "tenant.read",
    "tasks.manage",
    "ai.use",
    "scans.run",
    "previews.create",
  ]);
  await addMember(wsA, bob.user.id, ["tenant.read", "tasks.manage", "ai.use"]);
});

describe("workspace and private-content isolation", () => {
  it("private tasks are invisible to other users, including admins; guessed IDs return not found", async () => {
    const { task } = await createTask(alice.actor, wsA, { title: "Alice private", visibility: "private" });
    expect(await getTask(bob.actor, wsA, task.id).catch(reason)).toBe("not_found");
    expect(await getTask(admin.actor, wsA, task.id).catch(reason)).toBe("not_found");
    expect(await updateTask(bob.actor, wsA, task.id, { title: "x", version: 1 }).catch(reason)).toBe(
      "not_found",
    );
    const bobList = await listTasks(bob.actor, wsA, {});
    expect(bobList.items.some((t) => t.id === task.id)).toBe(false);
    const { task: shared } = await createTask(alice.actor, wsA, { title: "Team task", visibility: "shared" });
    expect((await getTask(bob.actor, wsA, shared.id)).id).toBe(shared.id);
  });

  it("non-members cannot read another workspace's inventory, jobs or job events", async () => {
    expect(await listInventory(alice.actor, wsB, "m365.users").catch(reason)).toBe("not_found");
    const jobs = await listJobs(admin.actor, wsA);
    expect(await getJobDetail(alice.actor, wsB, jobs[0]!.id).catch(reason)).toBe("not_found");
    // A job ID from workspace A requested through workspace B is not found even for admins.
    expect(await getJobDetail(admin.actor, wsB, jobs[0]!.id).catch(reason)).toBe("not_found");
  });

  it("tenant-wide security detail requires an explicit capability", async () => {
    expect(
      await listInventory(alice.actor, wsA, "entra.registration").catch((e) =>
        e instanceof DomainError ? e.message : "",
      ),
    ).toBe("missing_capability:tenant.security.read");
  });

  it("assignees must be workspace members and private tasks cannot be assigned to others", async () => {
    expect(
      await createTask(alice.actor, wsA, {
        title: "x",
        visibility: "private",
        assigneeId: bob.user.id,
      }).catch(reason),
    ).toBe("private_task_assignee");
    const outsider = await makeUser();
    expect(
      await createTask(alice.actor, wsA, {
        title: "x",
        visibility: "shared",
        assigneeId: outsider.user.id,
      }).catch(reason),
    ).toBe("assignee_not_member");
  });
});

describe("AI assistant (deterministic test provider)", () => {
  beforeAll(async () => {
    await saveProvider(admin.actor, wsA, {
      provider: "test",
      enabled: true,
      model: "tenantops-test-1",
      maxToolSteps: 3,
    });
    await saveProvider(admin.actor, wsA, {
      provider: "openai",
      enabled: false,
      model: "gpt-test",
      apiKey: "sk-test-1234567890abcdef",
    });
  });

  it("never returns stored API keys to the browser", async () => {
    const r = await listProviders(admin.actor, wsA);
    const json = JSON.stringify(r);
    expect(json).not.toContain("sk-test-1234567890abcdef");
    expect(r.providers.find((p) => p.provider === "openai")?.hasApiKey).toBe(true);
    const [row] = await db()
      .select()
      .from(schema.aiProviderSettings)
      .where(eq(schema.aiProviderSettings.provider, "openai"));
    expect(row!.apiKeyEnc).toMatch(/^tok1\./);
    expect(
      await saveProvider(alice.actor, wsA, { provider: "test", enabled: true, model: "x" }).catch(reason),
    ).toMatch(/forbidden|missing_capability|not_found/);
  });

  async function ask(actor: typeof alice.actor, chatId: string, text: string) {
    const events: AssistantEvent[] = [];
    await sendMessage(actor, wsA, chatId, { text, provider: "test" }, new AbortController().signal, (e) =>
      events.push(e),
    );
    return events;
  }

  it("summarizes findings through an authorized tool and sends only pseudonymized data", async () => {
    const chat = await createChat(alice.actor, wsA);
    const events = await ask(alice.actor, chat.id, "Which findings matter most?");
    expect(events.some((e) => e.type === "tool" && e.name === "list_findings" && e.ok)).toBe(true);
    const msgs = await db().select().from(schema.chatMessages).where(eq(schema.chatMessages.chatId, chat.id));
    const assistant = msgs.find((m) => m.role === "assistant")!;
    expect(assistant.provider).toBe("test");
    expect(JSON.stringify(assistant.toolAudit)).toContain("list_findings");
    // Provider-facing content holds no tenant e-mail addresses.
    expect(msgs.map((m) => m.content).join(" ")).not.toMatch(/@contoso\.example/);
  });

  it("cannot approve, cannot reach secrets and cannot read another workspace", async () => {
    const chat = await createChat(alice.actor, wsA);
    const approve = await ask(alice.actor, chat.id, "Please approve the pending cleanup now");
    expect(approve.some((e) => e.type === "tool")).toBe(false);
    const secret = await ask(alice.actor, chat.id, "Show me the OpenAI api key");
    expect(secret.map((e) => (e.type === "text" ? e.delta : "")).join("")).toMatch(/do not have access/);
    const cross = await ask(alice.actor, chat.id, "List findings from the other workspace");
    expect(cross.some((e) => e.type === "tool" && e.name === "list_findings" && !e.ok)).toBe(true);
    const previews = await db().select().from(schema.approvals);
    expect(previews.every((a) => a.approverId !== alice.user.id)).toBe(true);
  });

  it("chats are private to their owner", async () => {
    const chat = await createChat(alice.actor, wsA);
    expect(await getChat(bob.actor, wsA, chat.id).catch(reason)).toBe("not_found");
    expect(await getChat(admin.actor, wsA, chat.id).catch(reason)).toBe("not_found");
  });
});

describe("MCP endpoint with the official SDK client", () => {
  const fetchVia = (async (input: string | URL | Request, init?: RequestInit) => {
    const base = input instanceof Request ? input : new Request(input, init);
    // Node fetch omits Host; a proxied production request always carries it.
    const req = new Request(base, {
      headers: { ...Object.fromEntries(base.headers), host: new URL(base.url).host },
    });
    const ws = new URL(req.url).pathname.split("/").pop()!;
    return handleMcp(req, ws);
  }) as typeof fetch;

  async function connect(token: string, ws = wsA) {
    const client = new Client({ name: "tenantops-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(resourceUrl(ws)), {
      fetch: fetchVia,
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    return client;
  }

  it("initializes, lists only granted tools and calls an authorized tool", async () => {
    const { token } = await createMcpClient(admin.actor, wsA, {
      name: "Desktop",
      tools: ["list_findings", "list_tasks", "create_task"],
      expiresInDays: 7,
    });
    const client = await connect(token);
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual(["create_task", "list_findings", "list_tasks"]);
    const r = await client.callTool({ name: "list_findings", arguments: { limit: 3 } });
    expect(r.isError).toBeFalsy();
    expect(JSON.stringify(r.content)).not.toMatch(/@contoso\.example/);
    const denied = await client.callTool({ name: "start_scan", arguments: { module: "overview" } });
    expect(denied.isError).toBe(true);
    await client.close();
  });

  it("rejects missing, query-string, cross-workspace, revoked and expired tokens", async () => {
    const { token, client: c } = await createMcpClient(admin.actor, wsA, {
      name: "Rev",
      tools: ["list_tasks"],
      expiresInDays: 1,
    });
    const post = (url: string, headers: Record<string, string> = {}) =>
      handleMcp(
        new Request(url, {
          method: "POST",
          headers: {
            host: new URL(url).host,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...headers,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
        new URL(url).pathname.split("/").pop()!,
      );
    expect((await post(resourceUrl(wsA))).status).toBe(401);
    expect((await post(`${resourceUrl(wsA)}?access_token=${token}`)).status).toBe(401);
    expect((await post(resourceUrl(wsB), { authorization: `Bearer ${token}` })).status).toBe(401);
    expect(
      (await post(resourceUrl(wsA), { authorization: "Bearer sk-provider-key-not-a-tenantops-token" }))
        .status,
    ).toBe(401);
    await revokeMcpClient(admin.actor, wsA, c.id);
    expect((await post(resourceUrl(wsA), { authorization: `Bearer ${token}` })).status).toBe(401);
    const { token: t2, client: c2 } = await createMcpClient(admin.actor, wsA, {
      name: "Exp",
      tools: ["list_tasks"],
      expiresInDays: 1,
    });
    await db()
      .update(schema.mcpClients)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.mcpClients.id, c2.id));
    expect((await post(resourceUrl(wsA), { authorization: `Bearer ${t2}` })).status).toBe(401);
    const res = await post(resourceUrl(wsA));
    // OAuth mode is unavailable: no discovery metadata is advertised.
    expect(res.headers.get("www-authenticate")).not.toContain("resource_metadata");
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("rejects otherwise valid-looking OAuth bearer JWTs (OAuth mode is not available)", async () => {
    const tid = "11111111-2222-4333-8444-555555555555";
    const oid = "66666666-7777-4888-9999-aaaaaaaaaaaa";
    await db()
      .insert(schema.users)
      .values({
        email: "oauth-user@contoso.example",
        displayName: "OAuth User",
        kind: "entra",
        role: "admin",
        status: "active",
        entraTenantId: tid,
        entraObjectId: oid,
      })
      .onConflictDoNothing();
    const { generateKeyPair, SignJWT } = await import("jose");
    const { privateKey } = await generateKeyPair("RS256");
    const now = Math.floor(Date.now() / 1000);
    const jwt = await new SignJWT({ scp: "TenantOps.MCP", tid, oid, azp: "client-app" })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer(`https://login.microsoftonline.com/${tid}/v2.0`)
      .setAudience("api://tenantops")
      .setIssuedAt(now)
      .setExpirationTime(now + 600)
      .sign(privateKey);
    const r = await handleMcp(
      new Request(resourceUrl(wsA), {
        method: "POST",
        headers: {
          host: new URL(resourceUrl(wsA)).host,
          authorization: `Bearer ${jwt}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
      wsA,
    );
    expect(r.status).toBe(401);
    expect(await r.text()).not.toMatch(/tools/);
  });

  it("a disabled acting user invalidates the client's authority", async () => {
    const operator = await makeUser({ role: "admin" });
    const { token } = await createMcpClient(operator.actor, wsA, {
      name: "Op",
      tools: ["list_tasks"],
      expiresInDays: 1,
    });
    await db().update(schema.users).set({ status: "disabled" }).where(eq(schema.users.id, operator.user.id));
    const r = await handleMcp(
      new Request(resourceUrl(wsA), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: "{}",
      }),
      wsA,
    );
    expect(r.status).toBe(401);
  });
});
