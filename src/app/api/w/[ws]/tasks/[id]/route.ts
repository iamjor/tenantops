import { z } from "zod";
import { api } from "@/server/http/api";
import { deleteTask, updateTask } from "@/server/tasks/service";

export const PATCH = api({ auth: "user", body: z.unknown() }, async ({ body, actor, param }) =>
  updateTask(actor, await param("ws"), await param("id"), body),
);

export const DELETE = api({ auth: "user" }, async ({ actor, param }) => {
  await deleteTask(actor, await param("ws"), await param("id"));
  return { ok: true };
});
