import { z } from "zod";
import { cookies } from "next/headers";
import { api } from "@/server/http/api";
import { PREF_COOKIES } from "@/lib/utils";

/** Anonymous preference cookies for sign-in pages (not used once an account is signed in). */
export const POST = api(
  {
    auth: "none",
    body: z
      .object({ theme: z.enum(["light", "dark"]).optional(), locale: z.enum(["en", "de"]).optional() })
      .strict(),
    maxBody: 256,
  },
  async ({ body }) => {
    const jar = await cookies();
    const opts = { path: "/", sameSite: "lax" as const, maxAge: 365 * 86400, httpOnly: true };
    if (body.theme) jar.set(PREF_COOKIES.theme, body.theme, opts);
    if (body.locale) jar.set(PREF_COOKIES.locale, body.locale, opts);
    return { ok: true };
  },
);
