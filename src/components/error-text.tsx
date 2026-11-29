"use client";
import { useI18n } from "@/components/providers";
import type { ApiError } from "@/lib/api-client";

/** Maps a server error to a localized message without exposing internals. */
export function useErrorText() {
  const { tx, t } = useI18n();
  return (e: ApiError | null | undefined): string | null => {
    if (!e) return null;
    if (e.code === "network") return t("state.offline");
    if (e.code === "rate_limited") return t("state.rateLimited");
    if (e.code === "stale_version") return t("state.staleVersion");
    if (e.code === "unauthenticated" && e.reason === "invalid_credentials")
      return t("auth.invalidCredentials");
    const key = `err.${e.reason}`;
    const msg = tx(key);
    if (msg !== key) return msg;
    const byCode = tx(`err.${e.code}`);
    if (byCode !== `err.${e.code}`) return byCode;
    return t("err.generic", { ref: e.correlationId?.slice(0, 8) ?? "-" });
  };
}
