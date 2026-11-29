import * as React from "react";

/**
 * In-page section links for long administration pages (Microsoft 365 admin center style). Plain
 * anchors: keyboard and screen-reader friendly, no client state.
 */
export function SectionNav({ label, items }: { label: string; items: Array<{ id: string; label: string }> }) {
  return (
    <nav aria-label={label} className="-mx-1 overflow-x-auto pb-1">
      <ul className="flex gap-1 px-1">
        {items.map((it) => (
          <li key={it.id}>
            <a
              href={`#${it.id}`}
              className="inline-flex h-8 items-center whitespace-nowrap rounded-full border border-border bg-surface px-3 text-sm text-foreground no-underline hover:bg-surface-muted"
            >
              {it.label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
