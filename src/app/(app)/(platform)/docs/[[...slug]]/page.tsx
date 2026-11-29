import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { requireViewer, viewerPrefs } from "@/server/web/viewer";
import { translate } from "@/lib/i18n";
import { headingsOf } from "@/lib/markdown-model";
import { Markdown } from "@/components/markdown";
import { DocsSearch } from "@/components/docs/docs-search";
import { canRead, docBySlug, resolveDocLink, visibleSections } from "@/server/docs/manifest";
import { readDoc } from "@/server/docs/source";

export const metadata = { title: "Documentation" };

/**
 * In-app knowledge center. Pages come only from the manifest (src/server/docs/manifest.ts);
 * administrators see installation and recovery pages in addition to the user guides.
 */
export default async function DocsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug?: string[] }>;
  searchParams: Promise<{ doc?: string }>;
}) {
  const actor = await requireViewer("/docs");
  const { locale } = await viewerPrefs();
  const t = (k: string, v?: Record<string, string | number>) => translate(locale, k, v);
  const legacy = (await searchParams).doc;
  if (legacy && docBySlug(legacy)) redirect(`/docs/${legacy}`);
  const slug = ((await params).slug ?? ["index"]).join("/");
  const isAdmin = actor.user.role === "admin";
  const doc = docBySlug(slug);
  if (!doc || !canRead(doc, isAdmin)) notFound();
  const source = await readDoc(doc);
  const sections = visibleSections(isAdmin);
  const flat = sections.flatMap((s) => s.pages);
  const pos = flat.findIndex((d) => d.slug === doc.slug);
  const prev = pos > 0 ? flat[pos - 1] : null;
  const next = pos >= 0 && pos < flat.length - 1 ? flat[pos + 1] : null;
  const section = sections.find((s) => s.pages.some((d) => d.slug === doc.slug));
  const toc = source ? headingsOf(source).filter((h) => h.level === 2 || h.level === 3) : [];
  const nav = (
    <nav aria-label={t("docs.browse")} className="space-y-4 text-sm">
      {sections.map((s) => (
        <div key={s.id}>
          <p className="px-2 pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            {s.title}
          </p>
          <ul className="space-y-0.5">
            {s.pages.map((d) => (
              <li key={d.slug}>
                <Link
                  href={`/docs/${d.slug}`}
                  aria-current={d.slug === doc.slug ? "page" : undefined}
                  className={
                    d.slug === doc.slug
                      ? "block rounded-md bg-accent px-2 py-1.5 font-medium text-accent-foreground no-underline"
                      : "block rounded-md px-2 py-1.5 text-foreground no-underline hover:bg-surface-muted"
                  }
                >
                  {d.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  );
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          {section ? (
            <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {section.title}
            </p>
          ) : null}
          <h1 className="text-2xl font-semibold tracking-tight">{doc.title}</h1>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{doc.summary}</p>
        </div>
        <DocsSearch />
      </div>
      {locale !== "en" ? (
        <p className="rounded-md border border-border bg-surface-muted px-3 py-2 text-xs text-muted-foreground">
          {t("docs.englishOnly")}
        </p>
      ) : null}
      <div className="grid gap-6 lg:grid-cols-[13rem_minmax(0,1fr)] 2xl:grid-cols-[13rem_minmax(0,1fr)_12rem]">
        <aside className="lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6rem)] lg:self-start lg:overflow-y-auto">
          <details className="rounded-lg border border-border bg-surface p-2 lg:hidden">
            <summary className="cursor-pointer px-2 py-1 text-sm font-medium">{t("docs.browse")}</summary>
            <div className="mt-2">{nav}</div>
          </details>
          <div className="hidden lg:block">{nav}</div>
        </aside>
        <article
          className="min-w-0 rounded-lg border border-border bg-surface p-4 sm:p-6"
          aria-labelledby="doc-title"
        >
          <span id="doc-title" className="sr-only">
            {doc.title}
          </span>
          {toc.length > 1 ? (
            <details className="mb-4 rounded-md border border-border bg-surface-muted px-3 py-2 text-sm 2xl:hidden">
              <summary className="cursor-pointer font-medium">{t("docs.onThisPage")}</summary>
              <nav aria-label={t("docs.onThisPage")} className="mt-2">
                <ul className="space-y-1 border-l border-border">
                  {toc.map((h) => (
                    <li key={h.id} className={h.level === 3 ? "pl-5" : "pl-3"}>
                      <a
                        href={`#${h.id}`}
                        className="block text-muted-foreground no-underline hover:text-foreground"
                      >
                        {h.text}
                      </a>
                    </li>
                  ))}
                </ul>
              </nav>
            </details>
          ) : null}
          {source ? (
            <Markdown source={source} omitTitle resolveLink={(href) => resolveDocLink(doc.slug, href)} />
          ) : (
            <p className="text-sm text-muted-foreground">{t("misc.notAvailable")}</p>
          )}
          <div className="mt-8 flex flex-wrap justify-between gap-3 border-t border-border pt-4 text-sm">
            {prev ? (
              <Link href={`/docs/${prev.slug}`} className="inline-flex items-center gap-1">
                <ChevronLeft className="size-4" aria-hidden />
                <span>
                  <span className="sr-only">{t("docs.previous")}: </span>
                  {prev.title}
                </span>
              </Link>
            ) : (
              <span />
            )}
            {next ? (
              <Link href={`/docs/${next.slug}`} className="inline-flex items-center gap-1 text-right">
                <span>
                  <span className="sr-only">{t("docs.next")}: </span>
                  {next.title}
                </span>
                <ChevronRight className="size-4" aria-hidden />
              </Link>
            ) : null}
          </div>
          <p className="mt-3 text-xs text-muted-foreground">
            {t("docs.source", { file: `docs/${doc.file}` })}
          </p>
        </article>
        {toc.length > 1 ? (
          <nav
            aria-label={t("docs.onThisPage")}
            className="hidden text-sm 2xl:sticky 2xl:top-20 2xl:block 2xl:self-start"
          >
            <p className="pb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              {t("docs.onThisPage")}
            </p>
            <ul className="space-y-1 border-l border-border">
              {toc.map((h) => (
                <li key={h.id} className={h.level === 3 ? "pl-5" : "pl-3"}>
                  <a
                    href={`#${h.id}`}
                    className="block text-muted-foreground no-underline hover:text-foreground"
                  >
                    {h.text}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
      </div>
    </div>
  );
}
