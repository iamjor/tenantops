import { z } from "zod";
import { api } from "@/server/http/api";
import { requirePrivilegedAdmin } from "@/server/rbac/access";
import { createEntraInvitation, createLocalInvitation } from "@/server/auth/service";

const body = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("local"),
      email: z.string().max(254),
      displayName: z.string().min(1).max(120),
      workspaceId: z.uuid().nullish(),
      capabilities: z.array(z.string()).max(30).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("entra"),
      tenantId: z.uuid(),
      objectId: z.uuid(),
      email: z.string().max(254),
      displayName: z.string().min(1).max(120),
      workspaceId: z.uuid().nullish(),
      capabilities: z.array(z.string()).max(30).optional(),
    })
    .strict(),
]);

export const POST = api({ auth: "user", body }, async ({ body, actor }) => {
  requirePrivilegedAdmin(actor);
  if (body.kind === "local") return createLocalInvitation(actor.user, body);
  const inv = await createEntraInvitation(actor.user, body);
  return { invitationId: inv.id };
});
