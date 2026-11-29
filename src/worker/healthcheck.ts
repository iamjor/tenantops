// Container healthcheck: the worker writes a heartbeat file every 15 seconds.
import { readFileSync } from "node:fs";
const file = process.env.WORKER_HEARTBEAT_FILE ?? "/tmp/tenantops-worker-heartbeat";
try {
  const age = Date.now() - Number(readFileSync(file, "utf8"));
  process.exit(age < 90_000 ? 0 : 1);
} catch {
  process.exit(1);
}
