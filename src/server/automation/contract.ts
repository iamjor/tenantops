import { z } from "zod";

/**
 * TenantOps automation contract v1 (docs/examples/n8n/README.md). An n8n workflow must answer
 * through a Respond to Webhook node with exactly this shape; anything else is not completion
 * evidence and leaves the run uncertain.
 */
export const CONTRACT = "tenantops.automation.v1";

export const contractResponse = z.object({
  contract: z.literal(CONTRACT),
  runId: z.string(),
  status: z.enum(["completed", "failed"]),
  result: z.unknown().optional(),
  error: z
    .object({ code: z.string().max(80) })
    .partial()
    .optional(),
});

export const reportResult = z
  .object({
    summary: z.string().max(4000),
    items: z
      .array(z.object({ title: z.string().max(200), detail: z.string().max(1000).optional() }).strict())
      .max(50)
      .optional(),
  })
  .strict();

export const tasksResult = z
  .object({
    summary: z.string().max(4000).optional(),
    tasks: z
      .array(
        z
          .object({
            title: z.string().trim().min(1).max(200),
            notes: z.string().max(2000).optional(),
            priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
          })
          .strict(),
      )
      .max(10),
  })
  .strict();
