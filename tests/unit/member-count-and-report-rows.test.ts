import { describe, expect, it } from "vitest";
import { GraphClient, GraphDeferredError, GraphError, parseCsv } from "../../src/server/microsoft/graph";
import { LiveGraphTransport } from "../../src/server/microsoft/live-transport";
import { parseCount, readMemberCount } from "../../src/server/microsoft/collectors/graph-collectors";
import {
  normalizeReport,
  reportKey,
  reportRecords,
} from "../../src/server/microsoft/collectors/report-identity";
import { stepDiagnostics } from "../../src/server/jobs/step-details";

/**
 * Member counts through the production HTTP transport (fake fetch and token only), and report
 * identifier diagnostics through the real CSV parser. Synthetic values only.
 */

type Seen = { url: string; headers: Record<string, string> };

function liveClient(handler: (url: URL, headers: Record<string, string>) => Response) {
  const seen: Seen[] = [];
  const transport = new LiveGraphTransport(
    { tenantId: "t", clientId: "c", certRef: "synthetic.pfx" },
    {
      token: async () => "synthetic-token",
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
        seen.push({ url: url.href, headers });
        return handler(url, headers);
      }) as typeof fetch,
    },
  );
  const client = new GraphClient(transport, {
    baseDelayMs: 1,
    maxDelayMs: 1,
    maxRetries: 1,
    maxInlineWaitMs: 1000,
  });
  return { client, seen };
}
const text = (status: number, body: string, type = "text/plain") =>
  new Response(body, { status, headers: { "content-type": type } });
const json = (status: number, body: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });
const GROUP = "9a000000-0000-4000-8000-000000000001";
const far = () => Date.now() + 60_000;

describe("member count through the live transport", () => {
  it("asks for text/plain with ConsistencyLevel and parses the scalar", async () => {
    const { client, seen } = liveClient(() => text(200, "42"));
    expect(await readMemberCount(client, GROUP, far())).toEqual({ count: 42, method: "count_endpoint" });
    expect(seen[0]!.url).toBe(`https://graph.microsoft.com/v1.0/groups/${GROUP}/members/$count`);
    expect(seen[0]!.headers.Accept).toBe("text/plain");
    expect(seen[0]!.headers.ConsistencyLevel).toBe("eventual");
    expect(seen[0]!.headers.Authorization).toBe("Bearer synthetic-token");
  });

  it("accepts zero and a BOM or charset, and never turns unreadable bodies into zero", async () => {
    expect((await readMemberCount(liveClient(() => text(200, "0")).client, GROUP, far())).count).toBe(0);
    expect(
      (
        await readMemberCount(
          liveClient(() => text(200, "﻿7\n", "text/plain; charset=utf-8")).client,
          GROUP,
          far(),
        )
      ).count,
    ).toBe(7);
    for (const body of ["", "-1", "1e3", "12.5", "NaN", "abc", "99999999999999999"])
      expect(
        (await readMemberCount(liveClient(() => text(200, body)).client, GROUP, far())).count,
      ).toBeNull();
    expect(parseCount(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseCount(-3)).toBeNull();
  });

  it("falls back once to the documented @odata.count query when the request form is rejected", async () => {
    const { client, seen } = liveClient((url) =>
      url.pathname.endsWith("/$count")
        ? json(406, { error: { code: "NotAcceptable" } })
        : json(200, { value: [{ id: "u1" }], "@odata.count": 15 }),
    );
    expect(await readMemberCount(client, GROUP, far())).toEqual({ count: 15, method: "list_count" });
    expect(seen).toHaveLength(2);
    const fallback = new URL(seen[1]!.url);
    expect(fallback.pathname).toBe(`/v1.0/groups/${GROUP}/members`);
    expect(fallback.searchParams.get("$count")).toBe("true");
    expect(fallback.searchParams.get("$top")).toBe("1");
    expect(seen[1]!.headers.ConsistencyLevel).toBe("eventual");
    const missing = liveClient((url) =>
      url.pathname.endsWith("/$count") ? json(400, {}) : json(200, { value: [] }),
    );
    expect((await readMemberCount(missing.client, GROUP, far())).count).toBeNull();
  });

  it("does not fall back on refusals or missing groups and defers a long Retry-After", async () => {
    for (const status of [401, 403, 404]) {
      const { client, seen } = liveClient(() =>
        json(status, { error: { code: "x", message: "SYNTHETIC-RAW" } }),
      );
      await expect(readMemberCount(client, GROUP, far())).rejects.toBeInstanceOf(GraphError);
      expect(seen).toHaveLength(1);
    }
    const throttled = liveClient(() =>
      json(429, { error: { code: "TooManyRequests" } }, { "retry-after": "900" }),
    );
    await expect(readMemberCount(throttled.client, GROUP, far())).rejects.toBeInstanceOf(GraphDeferredError);
  });

  it("keeps a hostile group id inside the groups path", async () => {
    const { client, seen } = liveClient(() => text(200, "1"));
    await readMemberCount(client, "../../users/x?y=1", far());
    expect(new URL(seen[0]!.url).pathname).toBe("/v1.0/groups/..%2F..%2Fusers%2Fx%3Fy%3D1/members/$count");
  });
});

describe("report identifier diagnostics", () => {
  const SITE =
    "Report Refresh Date,Site Id,Site URL,Owner Display Name,Is Deleted,Last Activity Date,File Count,Active File Count,Page View Count,Visited Page Count,Storage Used (Byte),Storage Allocated (Byte),Root Web Template,Owner Principal Name,Report Period";

  it("names the placeholder rule and buckets without exposing values", () => {
    expect(reportKey("00000000-0000-0000-0000-000000000000")).toMatchObject({
      reject: "placeholder",
      subtype: "nil_guid",
    });
    expect(reportKey("0000")).toMatchObject({ reject: "placeholder", subtype: "zero_digits" });
    expect(reportKey("N/A")).toMatchObject({ reject: "placeholder", subtype: "listed_token" });
    // Not over-rejected: values that merely contain zeros or look like tokens inside are accepted.
    expect(reportKey("0001")).toMatchObject({ format: "opaque" });
    expect(reportKey("none-of-these")).toMatchObject({ format: "opaque" });
    expect(reportKey("{5E000000-0000-4000-8000-000000000001}")).toMatchObject({ format: "guid" });
  });

  it("keeps 6,400 nil-GUID site rows as report rows with metrics and bounded diagnostics", () => {
    const lines = [SITE];
    for (let i = 0; i < 6400; i++)
      lines.push(
        `2026-11-24,00000000-0000-0000-0000-000000000000,,,False,2026-11-23,${i},1,0,0,${i * 100},1000000,STS#3,,7`,
      );
    const n = normalizeReport(parseCsv(`﻿${lines.join("\r\n")}`), "Site Id");
    const r = reportRecords(
      n.rows,
      (row) => reportKey(n.col(row, "Site Id")),
      (row) => ({ used: Number(n.col(row, "Storage Used (Byte)")) }),
    );
    expect(r.records).toHaveLength(0);
    expect(r.counts).toMatchObject({
      rowsRead: 6400,
      placeholderIdRows: 6400,
      placeholderNilGuidRows: 6400,
      rejectedShapes: { guid_shape: 6400 },
      rejectedLengths: { "9-36": 6400 },
      rejectedDistinct: "1",
    });
    // Multiplicity and metrics are kept for the report view; nothing becomes an entity.
    expect(r.anonymous).toHaveLength(6400);
    expect(r.anonymous.every((a) => a.reason === "nil_guid")).toBe(true);
    expect(r.anonymous[6399]!.data.used).toBe(639900);
    const diag = stepDiagnostics({
      status: "partial",
      coverage: { ...r.counts, rejectedShapes: { ...r.counts.rejectedShapes, "raw-value": 3 } },
    });
    expect(diag?.coverage).toMatchObject({
      placeholderNilGuidRows: 6400,
      rejectedShapes: { guid_shape: 6400 },
      rejectedDistinct: "1",
    });
    expect(JSON.stringify(diag)).not.toContain("00000000-0000-0000-0000-000000000000");
    expect(JSON.stringify(diag)).not.toContain("raw-value");
  });

  it("keeps conflicting rows for one key with their multiplicity, none as the entity", () => {
    const n = normalizeReport(
      parseCsv(`Team Id,Team Name,Active Users\nabc123,A,1\nabc123,B,2\nabc123,B,2\ndef456,C,3\n`),
      "Team Id",
    );
    const r = reportRecords(
      n.rows,
      (row) => reportKey(n.col(row, "Team Id")),
      (row) => ({ users: n.col(row, "Active Users") }),
    );
    expect(r.records.map((x) => x.externalId)).toEqual(["opaque:def456"]);
    expect(r.anonymous.filter((a) => a.reason === "ambiguous")).toHaveLength(3);
  });
});
