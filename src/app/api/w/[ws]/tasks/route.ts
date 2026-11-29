import { z } from "zod";
import { api } from "@/server/http/api";
import { createTask, listTasks } from "@/server/tasks/service";

export const GET = api({ auth: "user" }, async ({ req, actor, param }) =>
  listTasks(actor, await param("ws"), Object.fromEntries(req.nextUrl.searchParams)),
);

export const POST = api(
  { auth: "user", body: z.unknown(), maxBody: 16 * 1024 },
  async ({ body, actor, param }) => (await createTask(actor, await param("ws"), body)).task,
);
