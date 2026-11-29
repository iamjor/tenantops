import { z } from "zod";
import { api } from "@/server/http/api";
import { createTaskFromFinding } from "@/server/tasks/service";

export const POST = api(
  {
    auth: "user",
    body: z
      .object({
        visibility: z.enum(["private", "shared"]).optional(),
        assigneeId: z.uuid().nullish(),
        dueDate: z.string().nullish(),
      })
      .strict(),
  },
  async ({ body, actor, param }) => {
    const r = await createTaskFromFinding(actor, await param("ws"), await param("id"), body);
    return { taskId: r.task.id, deduplicated: r.deduplicated };
  },
);
