import { z } from "zod";
import { api } from "@/server/http/api";
import { createEntitlement, listEntitlements } from "@/server/entitlements/service";

export const GET = api({ auth: "user" }, async ({ actor, param }) => ({
  items: await listEntitlements(actor, await param("ws")),
}));
export const POST = api({ auth: "user", body: z.unknown() }, async ({ body, actor, param }) =>
  createEntitlement(actor, await param("ws"), body),
);
