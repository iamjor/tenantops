import { z } from "zod";
import { api } from "@/server/http/api";
import { requestPasswordReset } from "@/server/auth/service";

export const POST = api(
  { auth: "none", body: z.object({ email: z.string().max(254) }).strict(), maxBody: 1024 },
  async ({ body, meta }) => requestPasswordReset(body.email, meta),
);
