import * as React from "react";
import { parseBlocks, stripInline, type Block, type ListBlock } from "@/lib/markdown-model";
import { CodeBlock } from "@/components/docs/code-block";
import { Diagram } from "@/components/docs/diagram";
import { cn } from "@/lib/utils";

/**
 * Markdown renderer for the shipped documentation (block model in src/lib/markdown-model.ts).
 * Output is React elements only: raw HTML in a document stays text. Links are rendered only for
 * https URLs, in-app absolute paths, same-page anchors and Markdown files the caller can resolve
 * (`resolveLink`); anything else, such as a repository source path, is shown as plain text.
 * Mermaid fences become locally rendered diagrams (src/lib/diagram.ts).
 */
type Resolve = (href: string) => string | null;

function inline(text: string, keyBase: string, resolve?: Resolve): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|(?<![\w*])\*[^*\s][^*]*\*(?![\w*])|\[[^\]]+\]\([^)\s]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    const k = `${keyBase}-${i++}`;
    if (tok.startsWith("`"))
      out.push(
        <code key={k} className="rounded bg-surface-muted px-1 py-0.5 font-mono text-[0.85em]">
          {tok.slice(1, -1)}
        </code>,
      );
    else if (tok.startsWith("**")) out.push(<strong key={k}>{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith("*")) out.push(<em key={k}>{tok.slice(1, -1)}</em>);
    else {
      const lm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok)!;
      const label = lm[1]!;
      const href = lm[2]!;
      let target: string | null = null;
      if (href.startsWith("https://")) target = href;
      else if (href.startsWith("#")) target = /^#[\w-]+$/.test(href) ? href : null;
      else if (href.startsWith("/") && !href.startsWith("//")) target = href;
      else if (resolve) target = resolve(href);
      out.push(
        target ? (
          <a
            key={k}
            href={target}
            rel={target.startsWith("https://") ? "noreferrer noopener" : undefined}
            className="underline underline-offset-2"
          >
            {inline(label, k, resolve)}
          </a>
        ) : (
          <span key={k} title={href}>
            {inline(label, k, resolve)}
          </span>
        ),
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function List({ list, k, resolve }: { list: ListBlock; k: string; resolve?: Resolve }) {
  const L = list.ordered ? "ol" : "ul";
  return (
    <L
      start={list.ordered && list.start !== 1 ? list.start : undefined}
      className={cn(
        list.ordered ? "list-decimal" : "list-disc",
        "space-y-1 pl-6 marker:text-muted-foreground",
      )}
    >
      {list.items.map((it, j) => (
        <li key={j}>
          {inline(it.text, `${k}-${j}`, resolve)}
          {it.children ? (
            <div className="mt-1">
              <List list={it.children} k={`${k}-${j}c`} resolve={resolve} />
            </div>
          ) : null}
        </li>
      ))}
    </L>
  );
}

const HEADING_CLASS = [
  "",
  "text-2xl font-semibold tracking-tight",
  "mt-8 border-b border-border pb-1 text-xl font-semibold tracking-tight",
  "mt-6 text-lg font-semibold",
  "mt-4 font-semibold",
];

export function Markdown({
  source,
  resolveLink,
  omitTitle = false,
}: {
  source: string;
  resolveLink?: Resolve;
  /** Skip the document's leading level-1 heading when the page already shows the title. */
  omitTitle?: boolean;
}) {
  const parsed = parseBlocks(source);
  const blocks =
    omitTitle && parsed[0]?.type === "heading" && parsed[0].level === 1 ? parsed.slice(1) : parsed;
  // Diagram titles come from the nearest preceding heading.
  const headingBefore: string[] = [];
  for (const b of blocks) {
    const prev = headingBefore[headingBefore.length - 1] ?? "Diagram";
    headingBefore.push(b.type === "heading" ? stripInline(b.text) : prev);
  }
  const render = (b: Block, idx: number): React.ReactNode => {
    const k = `b${idx}`;
    switch (b.type) {
      case "heading": {
        const Tag = `h${Math.min(b.level, 4)}` as "h1" | "h2" | "h3" | "h4";
        return (
          <Tag key={k} id={b.id} className={cn("group scroll-mt-20", HEADING_CLASS[b.level])}>
            {inline(b.text, k, resolveLink)}
            {b.level > 1 ? (
              <a
                href={`#${b.id}`}
                className="ml-2 text-sm text-muted-foreground no-underline opacity-0 group-hover:opacity-100 focus:opacity-100"
                aria-label={`Link to section: ${stripInline(b.text)}`}
              >
                #
              </a>
            ) : null}
          </Tag>
        );
      }
      case "paragraph":
        return <p key={k}>{inline(b.text, k, resolveLink)}</p>;
      case "list":
        return <List key={k} list={b} k={k} resolve={resolveLink} />;
      case "quote":
        return (
          <blockquote
            key={k}
            className="border-l-4 border-border-strong bg-surface-muted px-4 py-2 text-muted-foreground"
          >
            {inline(b.text, k, resolveLink)}
          </blockquote>
        );
      case "hr":
        return <hr key={k} className="border-border" />;
      case "code":
        return b.lang === "mermaid" ? (
          <Diagram key={k} source={b.text} title={headingBefore[idx]!} />
        ) : (
          <CodeBlock key={k} code={b.text} lang={b.lang} />
        );
      case "table":
        return (
          <div
            key={k}
            className="relative overflow-x-auto rounded-md border border-border"
            role="region"
            aria-label={b.head.map((h) => stripInline(h)).join(", ")}
            tabIndex={0}
          >
            <table className="w-full min-w-[520px] border-collapse text-sm">
              <thead className="bg-surface-muted text-left">
                <tr>
                  {b.head.map((c, j) => (
                    <th key={j} scope="col" className="px-3 py-2 font-semibold">
                      {inline(c, `${k}h${j}`, resolveLink)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {b.rows.map((r, ri) => (
                  <tr key={ri} className="border-t border-border align-top">
                    {r.map((c, j) => (
                      <td key={j} className="px-3 py-2">
                        {inline(c, `${k}r${ri}c${j}`, resolveLink)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
    }
  };
  return <div className="max-w-4xl space-y-3 text-sm leading-6">{blocks.map(render)}</div>;
}
