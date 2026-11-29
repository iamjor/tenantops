import { z } from "zod";
import { api } from "@/server/http/api";
import { queueDeepScan } from "@/server/inventory/deep-scan";

/** Queues an operator-selected, read-only deep scan for explicit Graph sites (see queueDeepScan). */
export const POST = api(
  {
    auth: "user",
    body: z
      .object({
        kind: z.enum(["libraries", "file_versions", "recycle_beta"]),
        siteIds: z.array(z.string().max(400)).min(1).max(50),
        acknowledgeExperimental: z.boolean().optional(),
        maxFiles: z.number().int().optional(),
        versionPages: z.number().int().optional(),
        driveIds: z.array(z.string().max(200)).max(20).optional(),
      })
      .strict(),
  },
  async ({ body, actor, param }) => queueDeepScan(actor, await param("ws"), body),
);
