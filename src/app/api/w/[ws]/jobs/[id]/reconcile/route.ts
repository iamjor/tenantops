import { api } from "@/server/http/api";
import { requestHoldReconcile } from "@/server/operations/previews";

/** Queues read-only reconciliation; held resources are released only on completion evidence. */
export const POST = api({ auth: "user" }, async ({ actor, param }) =>
  requestHoldReconcile(actor, await param("ws"), await param("id")),
);
