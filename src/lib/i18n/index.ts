import { en, type MessageKey } from "./en";
import { de } from "./de";

export type Locale = "en" | "de";
export const LOCALES: Locale[] = ["en", "de"];
export const dictionaries: Record<Locale, Record<MessageKey, string>> = { en, de };
export type { MessageKey };

export function isLocale(v: unknown): v is Locale {
  return v === "en" || v === "de";
}

export type Params = Record<string, string | number>;

export function translate(locale: Locale, key: MessageKey | string, params?: Params): string {
  const dict = dictionaries[locale] as Record<string, string>;
  let s = dict[key] ?? (en as Record<string, string>)[key] ?? key;
  if (params) for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
}

/** Looks up a key that may not exist (e.g. error reasons from the server); falls back. */
export function translateOptional(locale: Locale, key: string, fallback: string, params?: Params): string {
  const dict = dictionaries[locale] as Record<string, string>;
  return key in dict ? translate(locale, key, params) : fallback;
}
