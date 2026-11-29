import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { claimSpecificJob, TERMINAL_STATES } from "./queue";
import { executeJob } from "./framework";
import "./handlers/index";

/**
 * Runs the given jobs in this process until each is terminal or waiting on Microsoft
 * (polling states are re-run immediately, bounded). For the CLI, demo loading and tests.
 */
export async function runJobsInline(
  jobIds: string[],
  opts: { maxRounds?: number; ignoreRunAfter?: boolean } = {},
): Promise<void> {
  const owner = `inline:${process.pid}`;
  for (let round = 0; round < (opts.maxRounds ?? 20); round++) {
    let pending = 0;
    for (const id of jobIds) {
      const [j] = await db()
        .select({ state: schema.jobs.state })
        .from(schema.jobs)
        .where(eq(schema.jobs.id, id))
        .limit(1);
      if (!j || TERMINAL_STATES.includes(j.state) || j.state === "awaiting_approval") continue;
      pending++;
      if (opts.ignoreRunAfter !== false)
        await db()
          .update(schema.jobs)
          .set({ runAfter: new Date(0) })
          .where(eq(schema.jobs.id, id));
      const job = await claimSpecificJob(id, owner, 120);
      if (job) await executeJob(job, owner, 120);
    }
    if (!pending) return;
  }
}
