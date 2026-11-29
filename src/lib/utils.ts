import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export const PREF_COOKIES = { theme: "tenantops_theme", locale: "tenantops_locale" } as const;
