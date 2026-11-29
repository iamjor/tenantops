import { z } from "zod";
import { api } from "@/server/http/api";
import { updatePreferences } from "@/server/auth/service";
import { isValidTimeZone } from "@/lib/time";

export const POST = api(
  {
    auth: "user",
    body: z
      .object({
        theme: z.enum(["light", "dark"]).optional(),
        locale: z.enum(["en", "de"]).optional(),
        timezone: z.string().max(64).refine(isValidTimeZone).optional(),
        sidebarCollapsed: z.boolean().optional(),
      })
      .strict(),
    maxBody: 512,
  },
  async ({ body, actor }) => ({ preferences: await updatePreferences(actor.user, body) }),
);
