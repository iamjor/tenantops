import { z } from "zod";
import { api } from "@/server/http/api";
import { listProviders, saveProvider } from "@/server/ai/settings";

export const GET = api({ auth: "user" }, async ({ actor, param }) => listProviders(actor, await param("ws")));
export const PUT = api({ auth: "user", body: z.unknown(), maxBody: 8192 }, async ({ body, actor, param }) =>
  saveProvider(actor, await param("ws"), body),
);
