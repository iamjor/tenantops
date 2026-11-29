import { z } from "zod";
import { api } from "@/server/http/api";
import { resetBrandingAssets } from "@/server/branding/assets";

export const POST = api({ auth: "user", body: z.unknown() }, async ({ body, actor }) =>
  resetBrandingAssets(actor, body),
);
