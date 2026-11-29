import { z } from "zod";
import { api } from "@/server/http/api";
import { updateWorkspaceSettings } from "@/server/workspace/service";
import { isValidTimeZone } from "@/lib/time";
import { refreshableSources } from "@/server/microsoft/catalog";

const settings = z
  .object({
    timezone: z.string().max(64).refine(isValidTimeZone).optional(),
    requireMfa: z.boolean().optional(),
    inactiveDays: z.number().int().min(14).max(730).optional(),
    licenseHeadroomWarn: z.number().int().min(0).max(1000).optional(),
    mailboxWarnPercent: z.number().int().min(50).max(100).optional(),
    storageWarnPercent: z.number().int().min(50).max(100).optional(),
    deletedUserUrgentDays: z.number().int().min(1).max(29).optional(),
    credentialExpiryWarnDays: z.number().int().min(7).max(180).optional(),
    chatRetentionDays: z.number().int().min(1).max(365).optional(),
    refreshSchedule: z
      .object({
        enabled: z.boolean(),
        intervalHours: z.number().int().min(1).max(168),
        sources: z.array(z.string()).max(40).optional(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();

export const PATCH = api(
  { auth: "user", body: z.object({ settings, version: z.number().int() }).strict() },
  async ({ body, actor, param }) => {
    const allowed = new Set(refreshableSources());
    if (body.settings.refreshSchedule?.sources)
      body.settings.refreshSchedule.sources = body.settings.refreshSchedule.sources.filter((s) =>
        allowed.has(s),
      );
    const ws = await updateWorkspaceSettings(actor, await param("ws"), body.settings, body.version);
    return { version: ws.version, settings: ws.settings };
  },
);
