import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resetConfigForTests } from "../../src/server/config";
import { LivePowerShellRunner, SCRIPT_CATALOG } from "../../src/server/powershell/runner";

/**
 * Exercises the real process boundary (spawn without a shell, stdin JSON, JSON-lines stdout, exit
 * codes, kill on timeout, output limit) with synthetic stand-in scripts. No Microsoft module is
 * loaded and nothing contacts Microsoft 365.
 */
const pwsh = (() => {
  try {
    execFileSync("pwsh", ["-NoLogo", "-NoProfile", "-Command", "exit 0"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const result = (outcome: string, data: string) =>
  `[Console]::Out.WriteLine('{"type":"result","schemaVersion":1,"outcome":"${outcome}","data":${data}}')`;

const SCRIPTS: Partial<Record<keyof typeof SCRIPT_CATALOG, string>> = {
  // Microsoft accepted the job, the result line was written, then the process hung and was killed.
  "sp-version-trim-submit": `${result("ok", '{"phase":"accepted","submitted":true}')}\nStart-Sleep -Seconds 30\nexit 0`,
  // Typed pre-submit failure with the auth exit code.
  "sp-version-trim-stop": `${result("auth", '{"phase":"pre_submit","error":{"class":"auth"}}')}\nexit 30`,
  // Uncertain outcome code without a result line (lost response).
  "sp-version-trim-status": "exit 60",
  // Floods stdout beyond the configured byte limit.
  "sp-recycle-purge": "$s = 'x' * 4096; while ($true) { [Console]::Out.WriteLine($s) }",
  // Crashes with non-protocol output.
  "test-connection": "[Console]::Out.WriteLine('not json'); throw 'boom'",
};

describe.skipIf(!pwsh)("PowerShell runner process boundary", () => {
  let dir: string;
  const saved = { root: process.env.PS_SCRIPT_ROOT, max: process.env.PS_MAX_OUTPUT_BYTES };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "tenantops-ps-boundary-"));
    for (const [name, body] of Object.entries(SCRIPTS))
      writeFileSync(
        join(dir, SCRIPT_CATALOG[name as keyof typeof SCRIPT_CATALOG]),
        `$null = [Console]::In.ReadToEnd()\n${body}\n`,
      );
    process.env.PS_SCRIPT_ROOT = dir;
    process.env.PS_MAX_OUTPUT_BYTES = String(64 * 1024);
    resetConfigForTests();
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
    process.env.PS_SCRIPT_ROOT = saved.root;
    if (saved.max === undefined) delete process.env.PS_MAX_OUTPUT_BYTES;
    else process.env.PS_MAX_OUTPUT_BYTES = saved.max;
    resetConfigForTests();
  });

  const run = (script: keyof typeof SCRIPT_CATALOG, timeoutMs = 20_000) =>
    new LivePowerShellRunner().run(script, { connection: {} }, { timeoutMs });

  it("a process killed after writing its result reports timeout, not ok", async () => {
    const out = await run("sp-version-trim-submit", 3_000);
    expect(out.outcome).toBe("timeout");
    // The handler sees the accepted evidence but the overall outcome is not ok: it must reconcile.
    expect((out.result?.data as { phase: string }).phase).toBe("accepted");
  }, 30_000);

  it("maps typed failures, lost responses, output floods and crashes", async () => {
    const typed = await run("sp-version-trim-stop");
    expect(typed).toMatchObject({ exitCode: 30, outcome: "auth" });
    expect((typed.result?.data as { phase: string }).phase).toBe("pre_submit");
    const lost = await run("sp-version-trim-status");
    expect(lost).toMatchObject({ exitCode: 60, outcome: "uncertain", result: null });
    const flood = await run("sp-recycle-purge");
    expect(flood.outcome).toBe("output_limit");
    const crash = await run("test-connection");
    expect(crash.outcome).toBe("unexpected");
    expect(crash.result).toBeNull();
  }, 60_000);

  it("a cancelled signal kills the process and reports cancelled", async () => {
    const ac = new AbortController();
    const p = new LivePowerShellRunner().run(
      "sp-version-trim-submit",
      {},
      { signal: ac.signal, timeoutMs: 20_000 },
    );
    setTimeout(() => ac.abort(), 1_500);
    expect((await p).outcome).toBe("cancelled");
  }, 30_000);
});
