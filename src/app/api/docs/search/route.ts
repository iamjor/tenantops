import { z } from "zod";
import { api } from "@/server/http/api";
import { searchDocs } from "@/server/docs/source";

/** Documentation search for any signed-in user; results respect the page audience. */
export const GET = api(
  { auth: "user", body: z.object({ q: z.string().trim().max(100).default("") }) },
  async ({ body, actor }) => ({ items: await searchDocs(body.q, actor.user.role === "admin") }),
);
