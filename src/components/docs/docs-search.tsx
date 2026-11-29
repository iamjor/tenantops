"use client";
import * as React from "react";
import Link from "next/link";
import { Search, X } from "lucide-react";
import { useI18n } from "@/components/providers";
import { api } from "@/lib/api-client";

type Hit = { slug: string; title: string; heading: string; anchor: string; snippet: string };

/** Documentation search. Results come from the server and respect the page audience. */
export function DocsSearch() {
  const { t } = useI18n();
  const [q, setQ] = React.useState("");
  const [hits, setHits] = React.useState<Hit[] | null>(null);
  const [busy, setBusy] = React.useState(false);
  const id = React.useId();
  const wrap = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const term = q.trim();
    if (term.length < 2) return;
    const timer = setTimeout(async () => {
      setBusy(true);
      const r = await api<{ items: Hit[] }>(`/api/docs/search?q=${encodeURIComponent(term)}`);
      setBusy(false);
      setHits(r.ok ? r.data.items : []);
    }, 250);
    return () => clearTimeout(timer);
  }, [q]);

  React.useEffect(() => {
    const close = (e: MouseEvent) => {
      if (wrap.current && !wrap.current.contains(e.target as Node)) setHits(null);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, []);

  // Short queries show nothing; derived instead of reset in an effect.
  const shown = q.trim().length >= 2 ? hits : null;
  return (
    <div ref={wrap} className="relative w-full sm:w-80">
      <form role="search" onSubmit={(e) => e.preventDefault()} aria-label={t("docs.search")}>
        <label htmlFor={`${id}-q`} className="sr-only">
          {t("docs.search")}
        </label>
        <div className="relative">
          <Search
            className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            aria-hidden
          />
          <input
            id={`${id}-q`}
            type="search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                setQ("");
                setHits(null);
              }
            }}
            placeholder={t("docs.searchPlaceholder")}
            maxLength={100}
            autoComplete="off"
            aria-controls={shown ? `${id}-results` : undefined}
            className="h-9 w-full rounded-md border border-border-strong bg-surface pl-8 pr-8 text-sm"
          />
          {q ? (
            <button
              type="button"
              className="absolute right-1.5 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-surface-muted"
              aria-label={t("action.clear")}
              onClick={() => {
                setQ("");
                setHits(null);
              }}
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : null}
        </div>
      </form>
      <p className="sr-only" aria-live="polite">
        {busy ? t("app.loading") : shown ? t("docs.results", { count: shown.length }) : ""}
      </p>
      {shown ? (
        <div
          id={`${id}-results`}
          className="absolute right-0 z-40 mt-1 max-h-[60vh] w-full overflow-y-auto rounded-lg border border-border bg-surface p-1 shadow-xl sm:w-[28rem]"
        >
          {shown.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted-foreground">{t("docs.noResults")}</p>
          ) : (
            <ul aria-label={t("docs.results", { count: shown.length })}>
              {shown.map((h, i) => (
                <li key={`${h.slug}-${h.anchor}-${i}`}>
                  <Link
                    href={`/docs/${h.slug}${h.anchor ? `#${h.anchor}` : ""}`}
                    onClick={() => setHits(null)}
                    className="block rounded-md px-3 py-2 text-foreground no-underline hover:bg-surface-muted focus:bg-surface-muted"
                  >
                    <span className="block text-sm font-medium">{h.title}</span>
                    {h.heading !== h.title ? (
                      <span className="block text-xs text-muted-foreground">{h.heading}</span>
                    ) : null}
                    <span className="mt-0.5 block text-xs text-muted-foreground">{h.snippet}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
