import { z } from "zod";
import { api } from "@/server/http/api";
import { MAX_INPUT_BYTES, saveBrandingAsset } from "@/server/branding/assets";

// Base64 JSON upload: 1 MiB of image data is about 1.37 MiB encoded, plus a small envelope.
const MAX_BODY = Math.ceil((MAX_INPUT_BYTES * 4) / 3) + 4096;

export const POST = api({ auth: "user", body: z.unknown(), maxBody: MAX_BODY }, async ({ body, actor }) =>
  saveBrandingAsset(actor, body),
);
