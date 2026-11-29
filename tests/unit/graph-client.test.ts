import { describe, expect, it } from "vitest";
import {
  GraphClient,
  GraphDeferredError,
  GraphError,
  parseRetryAfter,
  GraphUncertainError,
  parseCsv,
  resolveGraphUrl,
  type GraphRequest,
  type GraphResponse,
  type GraphTransport,
} from "@/server/microsoft/graph";
import { classifyGraphError } from "@/server/microsoft/capabilities";

function transport(
  handler: (r: GraphRequest, n: number) => GraphResponse | Promise<GraphResponse>,
): GraphTransport & { calls: GraphRequest[] } {
  const calls: GraphRequest[] = [];
  return {
    kind: "fixture",
    calls,
    grantedRoles: async () => [],
    send: async (r) => (calls.push(r), handler(r, calls.length)),
  };
}
const res = (status: number, body: unknown, headers: Record<string, string> = {}): GraphResponse => ({
  status,
  headers: new Headers(headers),
  body,
  text: "",
});
const opts = { sleep: async () => {}, baseDelayMs: 1 };

describe("Graph client", () => {
  it("follows nextLink pagination and sends correlation headers", async () => {
    const t = transport((r) =>
      r.url.includes("skiptoken")
        ? res(200, { value: [{ id: 2 }] })
        : res(200, {
            value: [{ id: 1 }],
            "@odata.nextLink": "https://graph.microsoft.com/v1.0/users?$skiptoken=x",
          }),
    );
    const g = new GraphClient(t, { ...opts, correlationId: "c-1" });
    const ids: number[] = [];
    for await (const p of g.pages<{ id: number }>("/users")) ids.push(...p.items.map((i) => i.id));
    expect(ids).toEqual([1, 2]);
    expect(t.calls[0]!.headers!["client-request-id"]).toBe("c-1");
  });
  it("refuses pagination links to other hosts", async () => {
    expect(() => resolveGraphUrl("https://evil.example/v1.0/users")).toThrow(GraphError);
    const t = transport(() => res(200, { value: [], "@odata.nextLink": "https://evil.example/next" }));
    const g = new GraphClient(t, opts);
    await expect(
      (async () => {
        for await (const _ of g.pages("/users")) void _;
      })(),
    ).rejects.toThrow(GraphError);
  });
  it("retries reads on 429 honouring Retry-After", async () => {
    const waits: number[] = [];
    const t = transport((_, n) =>
      n === 1
        ? res(429, { error: { code: "TooManyRequests" } }, { "retry-after": "7" })
        : res(200, { ok: true }),
    );
    const g = new GraphClient(t, { ...opts, sleep: async (ms) => void waits.push(ms) });
    expect(await g.get("/x")).toEqual({ ok: true });
    expect(waits).toEqual([7000]);
  });
  it("does not shorten a long Retry-After: it defers instead of retrying early", async () => {
    expect(parseRetryAfter("600")).toBe(600_000);
    const sleeps: number[] = [];
    const t = transport(() => res(429, { error: { code: "TooManyRequests" } }, { "retry-after": "600" }));
    const g = new GraphClient(t, { ...opts, sleep: async (ms) => void sleeps.push(ms) });
    const e = await g.get("/x").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GraphDeferredError);
    expect((e as GraphDeferredError).waitMs).toBe(600_000);
    expect(t.calls).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });
  it("defers when the wait would end after the caller's deadline; reads wait out the shared gate", async () => {
    let clock = 1_000_000;
    const sleeps: number[] = [];
    const fake = {
      ...opts,
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
    };
    const t = transport((r, n) =>
      n === 1 ? res(429, {}, { "retry-after": "30" }) : res(200, { path: new URL(r.url).pathname }),
    );
    const g = new GraphClient(t, fake);
    await expect(g.get("/a", undefined, { deadlineAt: clock + 10_000 })).rejects.toBeInstanceOf(
      GraphDeferredError,
    );
    expect(t.calls).toHaveLength(1);
    // Another read of the same client respects the 30 s gate before sending anything.
    expect(await g.get("/b")).toEqual({ path: "/v1.0/b" });
    expect(sleeps).toEqual([30_000]);
    expect(t.calls).toHaveLength(2);
  });
  it("reads started while another is throttled wait for the same gate (no retry storm)", async () => {
    let clock = 0;
    const sent: Array<[string, number]> = [];
    let second: Promise<unknown> | null = null;
    const g: GraphClient = new GraphClient(
      transport((r, n) => {
        sent.push([new URL(r.url).pathname, clock]);
        return n === 1 ? res(429, {}, { "retry-after": "5" }) : res(200, { ok: n });
      }),
      {
        ...opts,
        now: () => clock,
        sleep: async (ms: number) => {
          clock += ms;
        },
        // A concurrent worker starts its read right after the first request was throttled.
        onThrottle: () => {
          second ??= g.get("/b");
        },
      },
    );
    await g.get("/a");
    await second;
    expect(sent[0]).toEqual(["/v1.0/a", 0]);
    expect(sent.slice(1).every(([, at]) => at >= 5000)).toBe(true);
    expect(sent.map(([path]) => path).sort()).toEqual(["/v1.0/a", "/v1.0/a", "/v1.0/b"]);
  });
  it("gives up after bounded retries with the throttle status (not deferred)", async () => {
    const t = transport(() => res(429, {}, { "retry-after": "1" }));
    const e = await new GraphClient(t, { ...opts, maxRetries: 2 }).get("/x").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(GraphError);
    expect(e).not.toBeInstanceOf(GraphDeferredError);
    expect((e as GraphError).status).toBe(429);
    expect(t.calls).toHaveLength(3);
  });
  it("never replays a mutation with an uncertain outcome", async () => {
    const t = transport(() => res(503, { error: { code: "ServiceUnavailable" } }));
    const g = new GraphClient(t, opts);
    await expect(g.mutate("PATCH", "/users/1", {})).rejects.toBeInstanceOf(GraphUncertainError);
    expect(t.calls).toHaveLength(1);
    const t2 = transport(() => {
      throw new Error("socket hang up");
    });
    await expect(new GraphClient(t2, opts).mutate("POST", "/x")).rejects.toBeInstanceOf(GraphUncertainError);
    expect(t2.calls).toHaveLength(1);
  });
  it("retries a throttled mutation (not processed) and reports definitive 4xx", async () => {
    const t = transport((_, n) => (n === 1 ? res(429, {}, { "retry-after": "0" }) : res(204, undefined)));
    expect((await new GraphClient(t, opts).mutate("POST", "/x")).status).toBe(204);
    const t2 = transport(() => res(400, { error: { code: "Request_BadRequest", message: "no seats" } }));
    await expect(new GraphClient(t2, opts).mutate("POST", "/x")).rejects.toBeInstanceOf(GraphError);
  });
  it("parses Microsoft 365 report CSV including quoted fields and BOM", () => {
    const rows = parseCsv('﻿A,B\r\n"x, y","q""z"\r\n');
    expect(rows).toEqual([{ A: "x, y", B: 'q"z' }]);
  });
});

describe("capability classification", () => {
  it("separates consent, license, role and transient failures", () => {
    expect(
      classifyGraphError(new GraphError(403, "Authorization_RequestDenied", ""), ["User.Read.All"], []).state,
    ).toBe("missing_consent");
    expect(
      classifyGraphError(
        new GraphError(403, "Authentication_RequestFromNonPremiumTenantOrB2CTenant", ""),
        ["AuditLog.Read.All"],
        ["AuditLog.Read.All"],
      ).state,
    ).toBe("not_licensed");
    expect(
      classifyGraphError(new GraphError(403, "Authorization_RequestDenied", ""), ["X"], ["X"]).state,
    ).toBe("insufficient_role_or_scope");
    expect(classifyGraphError(new GraphError(403, "SomethingElse", ""), ["X"], ["X"]).state).toBe("unknown");
    expect(classifyGraphError(new GraphError(429, "TooManyRequests", ""), [], []).state).toBe(
      "temporarily_unavailable",
    );
    expect(classifyGraphError(new Error("boom"), [], []).state).toBe("temporarily_unavailable");
  });
});
