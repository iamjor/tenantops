import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { config } from "../config";
import { redactString } from "../redact";

/**
 * Executes registered PowerShell scripts from the code-versioned catalog only.
 *
 * - spawn() with shell: false and a fixed argument vector; script paths come from SCRIPT_CATALOG,
 *   never from user input. No Invoke-Expression, no inline commands.
 * - Input is a JSON document on stdin (not argv, so it is not visible in the process list).
 * - Output protocol: one JSON object per stdout line, {"type":"progress"|"result"|"log", ...}.
 *   stdout and stderr are byte-bounded; the process is killed on timeout, overflow or abort.
 * - Minimal environment: no inherited secrets, isolated temporary HOME per run.
 */

export const SCRIPT_CATALOG = {
  "test-connection": "Test-TenantOpsConnection.ps1",
  "sp-site-inventory": "Get-TenantOpsSiteInventory.ps1",
  "sp-library-inventory": "Get-TenantOpsLibraryInventory.ps1",
  "sp-recycle-inventory": "Get-TenantOpsRecycleBin.ps1",
  "sp-recycle-purge": "Invoke-TenantOpsRecycleBinPurge.ps1",
  "sp-version-report-submit": "New-TenantOpsVersionReport.ps1",
  "sp-version-report-status": "Get-TenantOpsVersionReportStatus.ps1",
  "sp-version-report-analyze": "Get-TenantOpsVersionReportAnalysis.ps1",
  "sp-version-trim-submit": "Submit-TenantOpsVersionTrim.ps1",
  "sp-version-trim-status": "Get-TenantOpsVersionTrimStatus.ps1",
  "sp-version-trim-stop": "Stop-TenantOpsVersionTrim.ps1",
  "sp-retention-evidence": "Get-TenantOpsRetentionEvidence.ps1",
  "exo-shared-mailboxes": "Get-TenantOpsSharedMailboxes.ps1",
} as const;

export type ScriptName = keyof typeof SCRIPT_CATALOG;

/** Deterministic exit codes shared with scripts/powershell/lib/TenantOps.Common.psm1. */
export const EXIT = {
  ok: 0,
  partial: 10,
  validation: 20,
  auth: 30,
  throttled: 40,
  remote: 50,
  uncertain: 60,
  unexpected: 1,
} as const;

export const SCHEMA_VERSION = 1;

export type ScriptOutcome = {
  exitCode: number;
  outcome:
    | "ok"
    | "partial"
    | "validation"
    | "auth"
    | "throttled"
    | "remote"
    | "uncertain"
    | "unexpected"
    | "timeout"
    | "cancelled"
    | "output_limit";
  result: Record<string, unknown> | null;
  progress: Array<Record<string, unknown>>;
  stderr: string;
};

/**
 * Safe, flat failure fields from a script outcome. The script's error object is built by
 * Get-TenantOpsSafeError (no raw provider message); only closed-set or numeric fields are kept here,
 * so nothing else from the script output reaches step details, capability evidence or the UI.
 */
export function scriptFailureDetail(out: ScriptOutcome): Record<string, unknown> {
  const err = (out.result?.data as Record<string, unknown> | undefined)?.error as
    Record<string, unknown> | undefined;
  const detail: Record<string, unknown> = { exitCode: out.exitCode };
  if (!out.result) {
    // No protocol result: the script did not reach its own error handler (module import, missing
    // pwsh, killed by timeout/limit/cancel). The outcome says which, when known.
    detail.category = out.outcome === "timeout" ? "timeout" : "no_result";
    return detail;
  }
  if (!err || typeof err !== "object") return detail;
  const str = (v: unknown, re: RegExp) => (typeof v === "string" && re.test(v) ? v : undefined);
  const category = str(err.category, /^[a-z_]{1,40}$/);
  const stage = str(err.stage, /^[a-z_]{1,20}$/);
  const reason = str(err.reason, /^[a-z][a-z0-9_]{0,63}$/);
  const aadsts = str(err.aadsts, /^\d{5,7}$/);
  if (category) detail.category = category;
  if (stage) detail.stage = stage;
  if (reason) detail.code = reason;
  if (aadsts) detail.aadsts = aadsts;
  if (typeof err.httpStatus === "number" && err.httpStatus >= 100 && err.httpStatus < 600)
    detail.httpStatus = err.httpStatus;
  return detail;
}

export interface PowerShellRunner {
  readonly kind: "live" | "demo";
  run(
    script: ScriptName,
    input: Record<string, unknown>,
    opts?: {
      signal?: AbortSignal;
      timeoutMs?: number;
      onProgress?: (p: Record<string, unknown>) => void;
      correlationId?: string;
    },
  ): Promise<ScriptOutcome>;
}

function outcomeOf(code: number): ScriptOutcome["outcome"] {
  switch (code) {
    case EXIT.ok:
      return "ok";
    case EXIT.partial:
      return "partial";
    case EXIT.validation:
      return "validation";
    case EXIT.auth:
      return "auth";
    case EXIT.throttled:
      return "throttled";
    case EXIT.remote:
      return "remote";
    case EXIT.uncertain:
      return "uncertain";
    default:
      return "unexpected";
  }
}

export function scriptPath(script: ScriptName): string {
  const file = SCRIPT_CATALOG[script];
  if (!file) throw new Error("Unregistered script");
  const root = resolve(/*turbopackIgnore: true*/ config().PS_SCRIPT_ROOT);
  return join(/*turbopackIgnore: true*/ root, file);
}

export class LivePowerShellRunner implements PowerShellRunner {
  readonly kind = "live" as const;

  async run(
    script: ScriptName,
    input: Record<string, unknown>,
    opts: {
      signal?: AbortSignal;
      timeoutMs?: number;
      onProgress?: (p: Record<string, unknown>) => void;
      correlationId?: string;
    } = {},
  ): Promise<ScriptOutcome> {
    const c = config();
    const path = scriptPath(script);
    if (!existsSync(path)) throw new Error(`Script missing from catalog: ${SCRIPT_CATALOG[script]}`);
    const home = mkdtempSync(join(tmpdir(), "tenantops-ps-"));
    const maxBytes = c.PS_MAX_OUTPUT_BYTES;
    const timeoutMs = opts.timeoutMs ?? c.PS_TIMEOUT_SECONDS * 1000;
    const payload = JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      correlationId: opts.correlationId ?? null,
      ...input,
    });
    return new Promise<ScriptOutcome>((resolvePromise) => {
      const env: Record<string, string> = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        TMPDIR: home,
        LANG: "C.UTF-8",
        POWERSHELL_TELEMETRY_OPTOUT: "1",
        POWERSHELL_UPDATECHECK: "Off",
        PNPPOWERSHELL_UPDATECHECK: "Off",
        PNPPOWERSHELL_DISABLETELEMETRY: "true",
        ...(process.env.TENANTOPS_PS_MODULES ? { PSModulePath: process.env.TENANTOPS_PS_MODULES } : {}),
        ...(process.env.LD_LIBRARY_PATH ? { LD_LIBRARY_PATH: process.env.LD_LIBRARY_PATH } : {}),
        ...(process.env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT
          ? { DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: process.env.DOTNET_SYSTEM_GLOBALIZATION_INVARIANT }
          : {}),
        ...(process.env.TENANTOPS_SECRET_DIR
          ? { TENANTOPS_SECRET_DIR: process.env.TENANTOPS_SECRET_DIR }
          : {}),
      };
      const child = spawn(c.PWSH_PATH, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", path], {
        shell: false,
        cwd: home,
        env: env as NodeJS.ProcessEnv,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdoutBytes = 0;
      let stderr = "";
      let buf = "";
      let result: Record<string, unknown> | null = null;
      const progress: Array<Record<string, unknown>> = [];
      let forced: ScriptOutcome["outcome"] | null = null;
      const kill = (why: ScriptOutcome["outcome"]) => {
        if (!forced) forced = why;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      };
      const timer = setTimeout(() => kill("timeout"), timeoutMs);
      const onAbort = () => kill("cancelled");
      opts.signal?.addEventListener("abort", onAbort, { once: true });

      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
        try {
          const msg = JSON.parse(trimmed) as Record<string, unknown>;
          if (msg.type === "result") result = msg;
          else if (msg.type === "progress" && progress.length < 1000) {
            progress.push(msg);
            opts.onProgress?.(msg);
          }
        } catch {
          /* non-protocol output is ignored */
        }
      };
      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxBytes) return kill("output_limit");
        buf += chunk.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          handleLine(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (stderr.length < 16_384) stderr += chunk.toString("utf8").slice(0, 16_384 - stderr.length);
      });
      child.on("error", () => kill("unexpected"));
      child.on("close", (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        if (buf) handleLine(buf);
        rmSync(home, { recursive: true, force: true });
        const exitCode = code ?? -1;
        resolvePromise({
          exitCode,
          outcome: forced ?? outcomeOf(exitCode),
          result,
          progress,
          stderr: redactString(stderr, 4000),
        });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(payload);
    });
  }
}
