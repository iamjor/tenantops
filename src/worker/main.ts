/**
 * TenantOps worker: executes durable jobs from PostgreSQL with leases and heartbeats.
 * Runs registered handlers only; PowerShell is spawned from the versioned catalog only.
 */
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { hostname } from "node:os";
process.env.TENANTOPS_PROCESS ??= "worker";
import { config } from "../server/config";
import { claimJob } from "../server/jobs/queue";
import { executeJob, registeredTypes } from "../server/jobs/framework";
import "../server/jobs/handlers/index";
import { enqueueScheduledRefreshes, runMaintenance } from "../server/maintenance/tasks";
import { enqueueScheduledAutomations } from "../server/automation/service";
import { closeDb } from "../server/db/client";
import { log } from "../server/log";

const HEARTBEAT_FILE = process.env.WORKER_HEARTBEAT_FILE ?? "/tmp/tenantops-worker-heartbeat";
const owner = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
let stopping = false;
const running = new Set<Promise<void>>();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function slot(n: number) {
  const c = config();
  while (!stopping) {
    try {
      const job = await claimJob(owner, c.WORKER_LEASE_SECONDS, registeredTypes());
      if (!job) {
        await sleep(c.WORKER_POLL_MS);
        continue;
      }
      log("info", "job_claimed", {
        jobId: job.id,
        type: job.type,
        state: job.state,
        attempt: job.attempts,
        slot: n,
      });
      const p = executeJob(job, owner, c.WORKER_LEASE_SECONDS);
      running.add(p);
      await p.finally(() => running.delete(p));
    } catch (e) {
      log("error", "worker_loop_error", { error: e instanceof Error ? e.name : "unknown" });
      await sleep(5_000);
    }
  }
}

async function housekeeping() {
  let last = 0;
  while (!stopping) {
    try {
      writeFileSync(HEARTBEAT_FILE, String(Date.now()));
      if (Date.now() - last > 5 * 60_000) {
        last = Date.now();
        const m = await runMaintenance();
        await enqueueScheduledRefreshes();
        m.automations = await enqueueScheduledAutomations();
        log("debug", "maintenance", m);
      }
    } catch (e) {
      log("warn", "maintenance_failed", { error: e instanceof Error ? e.name : "unknown" });
    }
    await sleep(15_000);
  }
}

async function main() {
  const c = config();
  log("info", "worker_start", { owner, concurrency: c.WORKER_CONCURRENCY, handlers: registeredTypes() });
  const loops = [housekeeping(), ...Array.from({ length: c.WORKER_CONCURRENCY }, (_, i) => slot(i))];
  await Promise.all(loops);
}

async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log("info", "worker_stopping", { signal, running: running.size });
  // Give running jobs time to reach a checkpoint; unfinished leases expire and are resumed later.
  await Promise.race([Promise.allSettled([...running]), sleep(25_000)]);
  await closeDb();
  process.exit(0);
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
main().catch((e) => {
  log("error", "worker_fatal", { error: e instanceof Error ? e.message : String(e) });
  process.exit(1);
});
