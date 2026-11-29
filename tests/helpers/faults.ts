import { setClientDecoratorsForTests } from "../../src/server/microsoft/clients";
import type { PowerShellRunner, ScriptName, ScriptOutcome } from "../../src/server/powershell/runner";
import type { GraphRequest, GraphResponse, GraphTransport } from "../../src/server/microsoft/graph";

/** Plan entry for one PowerShell call: pass through, replace (never reaches the demo back end),
 * run then replace the result (remote side effect happened, response lost), run a side effect
 * before or after the call, or throw after the call. */
export type PsStep =
  | { mode: "pass" }
  | { mode: "replace"; out: ScriptOutcome }
  | { mode: "after"; out: ScriptOutcome }
  | { mode: "before"; fn: () => Promise<void> }
  | { mode: "then"; fn: () => Promise<void> }
  | { mode: "throwAfter"; error: Error };

export function scripted(outcome: ScriptOutcome["outcome"], data?: Record<string, unknown>): ScriptOutcome {
  return {
    exitCode: outcome === "ok" ? 0 : -1,
    outcome,
    result: data ? { type: "result", outcome, data } : null,
    progress: [],
    stderr: "",
  };
}

/** Counts PowerShell calls per script and injects faults at exact boundaries. */
export function psFaults(plan: (script: ScriptName, n: number) => PsStep = () => ({ mode: "pass" })) {
  const calls: Record<string, number> = {};
  setClientDecoratorsForTests({
    runner: (base): PowerShellRunner => ({
      kind: base.kind,
      async run(script, input, opts) {
        calls[script] = (calls[script] ?? 0) + 1;
        const step = plan(script, calls[script]!);
        if (step.mode === "replace") return step.out;
        if (step.mode === "before") await step.fn();
        const r = await base.run(script, input, opts);
        if (step.mode === "after") return step.out;
        if (step.mode === "then") await step.fn();
        if (step.mode === "throwAfter") throw step.error;
        return r;
      },
    }),
  });
  return { calls: (s: ScriptName) => calls[s] ?? 0 };
}

export const graphJson = (status: number, body: unknown): GraphResponse => ({
  status,
  headers: new Headers({ "content-type": "application/json" }),
  body,
  text: JSON.stringify(body),
});

/** Counts Graph requests and lets a test answer specific requests itself. */
export function graphFaults(
  intercept: (
    req: GraphRequest,
    path: string,
    counts: Record<string, number>,
  ) => GraphResponse | null | Promise<GraphResponse | null> = () => null,
) {
  const counts: Record<string, number> = {};
  setClientDecoratorsForTests({
    transport: (base): GraphTransport => ({
      kind: base.kind,
      grantedRoles: () => base.grantedRoles(),
      async send(req) {
        const path = decodeURIComponent(new URL(req.url).pathname.replace(/^\/v1\.0/, ""));
        const key = `${req.method} ${path}`;
        counts[key] = (counts[key] ?? 0) + 1;
        return (await intercept(req, path, counts)) ?? base.send(req);
      },
    }),
  });
  return { count: (method: string, path: string) => counts[`${method} ${path}`] ?? 0, counts };
}

export function clearFaults() {
  setClientDecoratorsForTests({ runner: null, transport: null });
}
