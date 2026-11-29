import { api } from "@/server/http/api";
import { requestCancel } from "@/server/jobs/queue";

export const POST = api({ auth: "user" }, async ({ actor, param }) =>
  requestCancel(actor, await param("ws"), await param("id")),
);
