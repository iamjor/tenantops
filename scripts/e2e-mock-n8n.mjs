// Synthetic n8n stand-in for the end-to-end harness (test only). Listens on loopback, answers
// the health endpoint and three production webhook paths with the TenantOps contract. It never
// contacts anything else and holds no real credentials.
import http from "node:http";

export const MOCK_N8N_SECRET = "e2e-synthetic-n8n-header-value";
export const MOCK_N8N_HEADER = "x-tenantops-token";

export function startMockN8n(port) {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = (status, data) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      if (req.method === "GET" && req.url === "/healthz") return json(200, { status: "ok" });
      if (req.headers[MOCK_N8N_HEADER] !== MOCK_N8N_SECRET)
        return json(403, { message: "Authorization data is wrong!" });
      let p = {};
      try {
        p = JSON.parse(body || "{}");
      } catch {
        return json(400, { message: "invalid json" });
      }
      const done = (result) =>
        json(200, { contract: "tenantops.automation.v1", runId: p.runId, status: "completed", result });
      if (req.url === "/webhook/tenantops-findings-summary") {
        const n = Array.isArray(p.context) ? p.context.length : 0;
        return done({
          summary: `Synthetic ${p.input?.period ?? "week"} summary: ${n} open findings.`,
          items: [],
        });
      }
      if (req.url === "/webhook/tenantops-started") return json(200, { message: "Workflow got started" });
      if (req.url === "/webhook/tenantops-tasks")
        return done({ tasks: [{ title: "Synthetic follow-up from n8n", priority: "normal" }] });
      return json(404, { message: "The requested webhook is not registered." });
    });
  });
  server.listen(port, "127.0.0.1");
  return server;
}
