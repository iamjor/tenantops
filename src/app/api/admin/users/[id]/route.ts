import { z } from "zod";
import { api } from "@/server/http/api";
import { requirePrivilegedAdmin } from "@/server/rbac/access";
import { setAccountRole, setAccountStatus } from "@/server/auth/service";
import { setUserMfaRequired } from "@/server/workspace/service";

export const PATCH = api(
  {
    auth: "user",
    body: z
      .object({
        status: z.enum(["active", "disabled"]).optional(),
        role: z.enum(["admin", "standard"]).optional(),
        mfaRequired: z.boolean().optional(),
      })
      .strict(),
  },
  async ({ body, actor, param }) => {
    requirePrivilegedAdmin(actor);
    const id = await param("id");
    if (body.status) await setAccountStatus(actor.user, id, body.status);
    if (body.role) await setAccountRole(actor.user, id, body.role);
    if (body.mfaRequired !== undefined) await setUserMfaRequired(actor, id, body.mfaRequired);
    return { ok: true };
  },
);
