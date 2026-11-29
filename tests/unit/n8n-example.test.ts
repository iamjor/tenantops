import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONTRACT, contractResponse, reportResult, tasksResult } from "../../src/server/automation/contract";

const dir = "docs/examples/n8n";
const json = (f: string) => JSON.parse(readFileSync(`${dir}/${f}`, "utf8"));

describe("n8n example workflow and contract fixtures", () => {
  it("fixtures match the contract TenantOps enforces", () => {
    const done = contractResponse.parse(json("fixtures/response-completed.json"));
    expect(reportResult.parse(done.result).summary).toContain("Synthetic");
    expect(
      tasksResult.parse(contractResponse.parse(json("fixtures/response-tasks.json")).result).tasks,
    ).toHaveLength(2);
    expect(contractResponse.parse(json("fixtures/response-failed.json")).status).toBe("failed");
    expect(json("fixtures/request.json").contract).toBe(CONTRACT);
  });

  it("the workflow is inactive, secret-free, webhook-only and answers through a Respond node", () => {
    const wf = json("tenantops-findings-summary.workflow.json");
    const raw = readFileSync(`${dir}/tenantops-findings-summary.workflow.json`, "utf8");
    expect(wf.active).toBe(false);
    expect(raw).not.toMatch(/"credentials"|apiKey|password|secret/i);
    const types = (wf.nodes as Array<{ type: string }>).map((n) => n.type);
    expect(types).toEqual([
      "n8n-nodes-base.webhook",
      "n8n-nodes-base.code",
      "n8n-nodes-base.respondToWebhook",
    ]);
    expect(types.some((t) => /schedule|cron|httpRequest|email|teams|slack/i.test(t))).toBe(false);
    const hook = wf.nodes[0].parameters;
    expect(hook).toMatchObject({
      httpMethod: "POST",
      authentication: "headerAuth",
      responseMode: "responseNode",
    });
  });

  it("the example code node turns the request fixture into a valid contract response", () => {
    const wf = json("tenantops-findings-summary.workflow.json");
    const code = wf.nodes[1].parameters.jsCode as string;
    const request = json("fixtures/request.json");
    const $input = { first: () => ({ json: { body: request } }) };
    const out = new Function("$input", code)($input) as Array<{ json: unknown }>;
    const parsed = contractResponse.parse(out[0]!.json);
    expect(parsed.runId).toBe(request.runId);
    expect(reportResult.parse(parsed.result).summary).toBe("Synthetic week summary: 2 open findings.");
  });
});
