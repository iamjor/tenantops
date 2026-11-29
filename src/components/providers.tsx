"use client";
import * as React from "react";
import { translate, type Locale, type MessageKey, type Params } from "@/lib/i18n";
import { TooltipProvider } from "@/components/ui/tooltip";

type Ctx = {
  locale: Locale;
  timezone: string;
  authenticated: boolean;
  t: (key: MessageKey, params?: Params) => string;
  tx: (key: string, params?: Params) => string;
  announce: (message: string) => void;
};

const I18nCtx = React.createContext<Ctx | null>(null);

/**
 * Locale, timezone and a polite live region for status announcements (theme/language changes,
 * save confirmations). The full dictionary is bundled client-side; it contains no secrets.
 */
export function Providers({
  locale,
  timezone,
  authenticated,
  children,
}: {
  locale: Locale;
  timezone: string;
  authenticated: boolean;
  children: React.ReactNode;
}) {
  const [message, setMessage] = React.useState("");
  const value = React.useMemo<Ctx>(
    () => ({
      locale,
      timezone,
      authenticated,
      t: (k, p) => translate(locale, k, p),
      tx: (k, p) => translate(locale, k, p),
      announce: (m) => {
        setMessage("");
        setTimeout(() => setMessage(m), 30);
      },
    }),
    [locale, timezone, authenticated],
  );
  return (
    <I18nCtx.Provider value={value}>
      <TooltipProvider>{children}</TooltipProvider>
      <div aria-live="polite" role="status" className="sr-only">
        {message}
      </div>
    </I18nCtx.Provider>
  );
}

export function useI18n(): Ctx {
  const c = React.useContext(I18nCtx);
  if (!c) throw new Error("Providers missing");
  return c;
}
