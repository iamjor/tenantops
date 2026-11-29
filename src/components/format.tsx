"use client";
import { useI18n } from "@/components/providers";
import { formatBytes, formatDate, formatDateTime, formatNumber } from "@/lib/time";

export function useFormat() {
  const { locale, timezone } = useI18n();
  return {
    dt: (v: unknown) =>
      typeof v === "string" || v instanceof Date
        ? Number.isNaN(new Date(v as string).getTime())
          ? "-"
          : formatDateTime(v as string, locale, timezone)
        : "-",
    date: (v: unknown) =>
      typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v) ? formatDate(v.slice(0, 10), locale) : "-",
    num: (v: unknown, opts?: Intl.NumberFormatOptions) =>
      typeof v === "number" && Number.isFinite(v) ? formatNumber(v, locale, opts) : "-",
    bytes: (v: unknown) => formatBytes(typeof v === "number" ? v : null, locale),
    rel: (v: unknown) => {
      if (typeof v !== "string" && !(v instanceof Date)) return "-";
      const d = new Date(v as string).getTime();
      if (Number.isNaN(d)) return "-";
      const diff = (d - Date.now()) / 1000;
      const rtf = new Intl.RelativeTimeFormat(locale === "de" ? "de" : "en", { numeric: "auto" });
      const abs = Math.abs(diff);
      if (abs < 60) return rtf.format(Math.round(diff), "second");
      if (abs < 3600) return rtf.format(Math.round(diff / 60), "minute");
      if (abs < 86400) return rtf.format(Math.round(diff / 3600), "hour");
      return rtf.format(Math.round(diff / 86400), "day");
    },
  };
}
