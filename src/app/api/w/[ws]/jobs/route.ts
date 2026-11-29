import { api } from "@/server/http/api";
import { listJobs } from "@/server/jobs/queue";

export const GET = api({ auth: "user" }, async ({ req, actor, param }) => ({
  items: await listJobs(actor, await param("ws"), {
    active: req.nextUrl.searchParams.get("active") === "1",
    limit: 100,
  }),
}));
