import { api } from "@/server/http/api";
import { acknowledgeScopeHold } from "@/server/operations/previews";

/** Records a human acknowledgement of an unresolved outcome. Never releases the barrier. */
export const POST = api({ auth: "user" }, async ({ actor, param }) =>
  acknowledgeScopeHold(actor, await param("ws"), await param("id")),
);
