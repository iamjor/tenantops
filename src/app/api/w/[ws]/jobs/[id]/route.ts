import { api } from "@/server/http/api";
import { getJobDetail } from "@/server/jobs/queue";

export const GET = api({ auth: "user" }, async ({ actor, param }) =>
  getJobDetail(actor, await param("ws"), await param("id")),
);
