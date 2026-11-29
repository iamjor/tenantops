import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

// The E2E app processes run with scripts/e2e-egress-guard.mjs. Targets are a reserved .invalid
// name and a TEST-NET address, so even a broken guard would not contact a real service; it would
// fail with a different error code instead of the guard's.
const guard = pathToFileURL(resolve(__dirname, "../../scripts/e2e-egress-guard.mjs")).href;

const probe = `
const http = await import("node:http");
const https = await import("node:https");
const results = {};
const code = (e) => e?.cause?.code ?? e?.code ?? String(e);
try { await fetch("https://api.example.invalid/v1/chat"); results.fetch = "connected"; } catch (e) { results.fetch = code(e); }
results.https = await new Promise((r) => {
  const req = https.request({ host: "192.0.2.10", port: 443, path: "/" }, () => r("connected"));
  req.on("error", (e) => r(e.code));
  req.end();
});
const server = http.createServer((_q, s) => s.end("ok"));
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
results.loopback = await (await fetch("http://127.0.0.1:" + port + "/")).text();
results.localhost = await (await fetch("http://localhost:" + port + "/")).text().catch((e) => code(e));
server.close();
console.log(JSON.stringify(results));
`;

describe("E2E egress guard", () => {
  it("blocks non-loopback connections through fetch and https and allows loopback", () => {
    const r = spawnSync(process.execPath, ["--import", guard, "--input-type=module", "-e", probe], {
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout.trim().split("\n").pop()!);
    expect(out.fetch).toBe("E2E_EGRESS_BLOCKED");
    expect(out.https).toBe("E2E_EGRESS_BLOCKED");
    expect(out.loopback).toBe("ok");
    expect(r.stderr).toContain('"msg":"e2e_egress_blocked","host":"api.example.invalid"');
  });
});
