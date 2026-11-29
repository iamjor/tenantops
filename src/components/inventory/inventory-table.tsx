"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import { ArrowDown, ArrowUp, ArrowUpDown, Download, Inbox, RefreshCw, Search, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input, Select } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Drawer } from "@/components/ui/dialog";
import { Freshness, type FreshnessView } from "@/components/status";
import { Badge } from "@/components/ui/badge";
import { RelTime } from "@/components/rel-time";
import { cn } from "@/lib/utils";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, query, type ApiError } from "@/lib/api-client";
import { COLUMNS, type ColumnDef } from "./columns";
import type { MessageKey } from "@/lib/i18n";

export type InventoryRow = {
  externalId: string;
  data: Record<string, unknown>;
  lastSeenAt: string;
  missingSince: string | null;
};
type ListResponse = {
  items: InventoryRow[];
  hasMore: boolean;
  total: number;
  page: number;
  pageSize: number;
  freshness: FreshnessView;
  /** Optional detail sources with their own status (for example storage for the site list). */
  related?: FreshnessView[];
};

export type InventoryTableProps = {
  workspaceId: string;
  source: string;
  caption: string;
  /** Fixed filters applied by the page (for example userType=Guest). */
  fixedFilters?: Record<string, string>;
  scopePrefix?: string;
  capability?: string | null;
  /**
   * "report_rows": snapshot-scoped report rows without entity identity (separate API, columns
   * and labels); default: entity inventory.
   */
  view?: "inventory" | "report_rows";
  /** Capability states of related detail sources, by source key. */
  relatedCapabilities?: Record<string, string>;
  selectable?: boolean;
  onSelectionChange?: (rows: InventoryRow[]) => void;
  actions?: (selected: InventoryRow[], clear: () => void) => React.ReactNode;
  canExport?: boolean;
  pageSize?: number;
  refreshKey?: number;
};

/**
 * Server-paginated inventory table. Search, filters and sorting are whitelisted on the server.
 * Sort state is exposed via aria-sort; the table scrolls inside a labelled region on small screens.
 */
export function InventoryTable(p: InventoryTableProps) {
  const { t, tx } = useI18n();
  const errText = useErrorText();
  const rowsView = p.view === "report_rows";
  const columns: ColumnDef[] = COLUMNS[rowsView ? `report_rows:${p.source}` : p.source] ?? [];
  const apiBase = `/api/w/${p.workspaceId}/${rowsView ? "report-rows" : "inventory"}/${encodeURIComponent(p.source)}`;
  const [q, setQ] = React.useState("");
  const [submittedQ, setSubmittedQ] = React.useState("");
  const [filters, setFilters] = React.useState<Record<string, string>>({});
  const [sort, setSort] = React.useState<{ key: string; dir: "asc" | "desc" } | null>(null);
  const [page, setPage] = React.useState(1);
  const [data, setData] = React.useState<ListResponse | null>(null);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [selected, setSelected] = React.useState<Map<string, InventoryRow>>(new Map());
  const [detail, setDetail] = React.useState<InventoryRow | null>(null);
  const regionId = React.useId();
  const detailTrigger = React.useRef<HTMLElement | null>(null);

  const params = React.useMemo(() => {
    const f = { ...filters, ...(p.fixedFilters ?? {}) };
    const out: Record<string, string | number | undefined> = {
      q: submittedQ || undefined,
      sort: sort?.key,
      dir: sort?.dir,
      page,
      pageSize: p.pageSize ?? 25,
      scope: p.scopePrefix,
    };
    for (const [k, v] of Object.entries(f)) if (v) out[`f.${k}`] = v;
    return out;
  }, [filters, p.fixedFilters, submittedQ, sort, page, p.pageSize, p.scopePrefix]);

  const load = React.useCallback(async () => {
    setLoading(true);
    const r = await api<ListResponse>(`${apiBase}${query(params)}`);
    setLoading(false);
    if (r.ok) {
      setData(r.data);
      setError(null);
    } else setError(r.error);
  }, [apiBase, params]);

  useLoad(load, p.refreshKey);

  const clear = () => {
    setSelected(new Map());
    p.onSelectionChange?.([]);
  };
  const toggle = (row: InventoryRow) => {
    const next = new Map(selected);
    if (next.has(row.externalId)) next.delete(row.externalId);
    else next.set(row.externalId, row);
    setSelected(next);
    p.onSelectionChange?.([...next.values()]);
  };
  const allOnPage = data?.items.length ? data.items.every((r) => selected.has(r.externalId)) : false;
  const toggleAll = () => {
    const next = new Map(selected);
    for (const r of data?.items ?? []) {
      if (allOnPage) next.delete(r.externalId);
      else next.set(r.externalId, r);
    }
    setSelected(next);
    p.onSelectionChange?.([...next.values()]);
  };
  const filterable = columns.filter((c) => c.filter && !(p.fixedFilters && c.filter.key in p.fixedFilters));
  const primary = columns[0];

  const filtersActive = Boolean(submittedQ) || Object.values(filters).some(Boolean);
  const clearFilters = () => {
    setQ("");
    setSubmittedQ("");
    setFilters({});
    setPage(1);
  };
  const pageSize = data?.pageSize ?? p.pageSize ?? 25;
  const from = data && data.items.length ? (data.page - 1) * pageSize + 1 : 0;
  const to = data ? from + Math.max(data.items.length - 1, 0) : 0;
  const colSpan = columns.length + (p.selectable ? 1 : 0);

  return (
    <div className="space-y-3">
      {/* Command bar: only actions that already exist and are authorized for this table. */}
      <div className="flex flex-wrap items-end gap-2 rounded-lg border border-border bg-surface p-2">
        <form
          role="search"
          className="flex min-w-0 flex-1 gap-2 sm:max-w-sm"
          onSubmit={(e) => {
            e.preventDefault();
            setPage(1);
            setSubmittedQ(q.trim());
          }}
        >
          <label className="sr-only" htmlFor={`${regionId}-q`}>
            {t("action.search")}: {p.caption}
          </label>
          <Input
            id={`${regionId}-q`}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={t("action.search")}
            maxLength={100}
          />
          <Button type="submit" variant="secondary" size="icon" aria-label={t("action.search")}>
            <Search aria-hidden />
          </Button>
        </form>
        {filterable.map((c) => (
          <div key={c.filter!.key} className="flex flex-col gap-1">
            <label className="text-xs text-muted-foreground" htmlFor={`${regionId}-${c.filter!.key}`}>
              {t(c.label)}
            </label>
            <Select
              id={`${regionId}-${c.filter!.key}`}
              value={filters[c.filter!.key] ?? ""}
              onChange={(e) => {
                setPage(1);
                setFilters((f) => ({ ...f, [c.filter!.key]: e.target.value }));
              }}
              className="h-9 w-auto min-w-32"
            >
              <option value="">{t("table.filterAll")}</option>
              {c.filter!.options.map((o) => (
                <option key={o.value} value={o.value}>
                  {tx(o.label)}
                </option>
              ))}
            </Select>
          </div>
        ))}
        {filtersActive ? (
          <Button variant="ghost" size="sm" onClick={clearFilters}>
            <X aria-hidden />
            {t("table.clearFilters")}
          </Button>
        ) : null}
        <div className="ml-auto flex items-center gap-1">
          <Button variant="ghost" size="sm" onClick={() => void load()} aria-label={t("table.reload")}>
            <RefreshCw aria-hidden className={loading ? "motion-safe:animate-spin" : undefined} />
            <span className="hidden sm:inline">{t("table.reload")}</span>
          </Button>
          {p.canExport ? (
            <Button asChild variant="secondary" size="sm">
              <a href={`${apiBase}/export${query({ ...params, page: undefined, pageSize: undefined })}`}>
                <Download aria-hidden />
                {t("action.export")}
              </a>
            </Button>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <Freshness f={data?.freshness ?? null} capability={p.capability} />
          {data?.related?.length ? (
            <ul className="flex flex-col gap-1" aria-label={t("fresh.related")}>
              {data.related.map((r) => (
                <li key={r.source} className="flex flex-wrap items-center gap-x-2 text-xs">
                  <span className="font-medium text-muted-foreground">{tx(`src.${r.source}`)}:</span>
                  <Freshness
                    f={r}
                    capability={r.source ? (p.relatedCapabilities?.[r.source] ?? null) : null}
                  />
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground" aria-live="polite">
          {loading && data
            ? t("table.updating")
            : data
              ? t("table.showing", { from, to, total: data.total })
              : null}
        </p>
      </div>
      {p.selectable && selected.size > 0 && p.actions ? (
        <div
          className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-accent px-3 py-2 text-sm"
          role="region"
          aria-label={t("table.selected", { count: selected.size })}
        >
          <span className="font-medium">{t("table.selected", { count: selected.size })}</span>
          {p.actions([...selected.values()], clear)}
          <Button variant="ghost" size="sm" onClick={clear}>
            {t("action.clear")}
          </Button>
        </div>
      ) : null}
      {error ? (
        <Alert tone="danger" live title={t("state.loadFailed")}>
          <span className="flex flex-wrap items-center gap-2">
            {errText(error)}
            <Button variant="secondary" size="sm" onClick={() => void load()}>
              {t("table.retry")}
            </Button>
          </span>
        </Alert>
      ) : null}
      <div
        role="region"
        aria-labelledby={`${regionId}-caption`}
        tabIndex={0}
        aria-busy={loading}
        className={cn(
          "relative max-h-[70vh] overflow-auto rounded-lg border border-border bg-surface",
          loading && data && "opacity-70",
        )}
      >
        <table className="w-full min-w-[640px] border-collapse text-sm">
          <caption id={`${regionId}-caption`} className="sr-only">
            {p.caption}. {t("table.scrollHint")}
          </caption>
          <thead className="sticky top-0 z-10 bg-surface-muted text-left shadow-[inset_0_-1px_0_var(--border)]">
            <tr>
              {p.selectable ? (
                <th scope="col" className="w-10 px-3 py-2">
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--primary)]"
                    checked={allOnPage}
                    onChange={toggleAll}
                    aria-label={t("action.selectAll")}
                  />
                </th>
              ) : null}
              {columns.map((c) => {
                const active = Boolean(sort && c.sortKey && sort.key === c.sortKey);
                const ariaSort = active
                  ? sort!.dir === "asc"
                    ? "ascending"
                    : "descending"
                  : c.sortKey
                    ? "none"
                    : undefined;
                return (
                  <th
                    key={c.key}
                    scope="col"
                    aria-sort={ariaSort}
                    className="whitespace-nowrap px-3 py-2 font-semibold"
                  >
                    {c.sortKey ? (
                      <button
                        className="inline-flex items-center gap-1 hover:underline"
                        onClick={() => {
                          setPage(1);
                          setSort(
                            active && sort!.dir === "asc"
                              ? { key: c.sortKey!, dir: "desc" }
                              : { key: c.sortKey!, dir: "asc" },
                          );
                        }}
                      >
                        {t(c.label)}
                        {active ? (
                          sort!.dir === "asc" ? (
                            <ArrowUp className="size-3.5" aria-hidden />
                          ) : (
                            <ArrowDown className="size-3.5" aria-hidden />
                          )
                        ) : (
                          <ArrowUpDown className="size-3.5 opacity-50" aria-hidden />
                        )}
                      </button>
                    ) : (
                      t(c.label)
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {data?.items.map((row) => (
              <tr
                key={row.externalId}
                className={cn(
                  "border-t border-border hover:bg-surface-muted/60",
                  selected.has(row.externalId) && "bg-row-selected hover:bg-row-selected",
                )}
              >
                {p.selectable ? (
                  <td className="px-3 py-2">
                    <input
                      type="checkbox"
                      className="size-4 accent-[var(--primary)]"
                      checked={selected.has(row.externalId)}
                      onChange={() => toggle(row)}
                      aria-label={t("action.selectRow", {
                        name: String(primary?.text?.(row.data) ?? row.externalId),
                      })}
                    />
                  </td>
                ) : null}
                {columns.map((c, i) => (
                  <td key={c.key} className="max-w-[28rem] px-3 py-2 align-top">
                    {i === 0 ? (
                      <button
                        className="text-left font-medium text-primary hover:underline"
                        onClick={(e) => {
                          detailTrigger.current = e.currentTarget;
                          setDetail(row);
                        }}
                      >
                        <c.Cell d={row.data} />
                      </button>
                    ) : (
                      <c.Cell d={row.data} />
                    )}
                  </td>
                ))}
              </tr>
            ))}
            {!loading && data && data.items.length === 0 ? (
              <tr>
                <td colSpan={colSpan} className="px-3 py-10 text-center text-muted-foreground">
                  <span className="flex flex-col items-center gap-2">
                    <Inbox aria-hidden className="size-6 opacity-60" />
                    <span>{data.freshness.lastSuccessAt ? t("table.empty") : t("table.noData")}</span>
                    {filtersActive ? (
                      <Button variant="link" size="sm" onClick={clearFilters}>
                        {t("table.clearFilters")}
                      </Button>
                    ) : null}
                  </span>
                </td>
              </tr>
            ) : null}
            {loading && !data
              ? Array.from({ length: 5 }, (_, i) => (
                  <tr key={`sk-${i}`} className="border-t border-border" aria-hidden>
                    <td colSpan={colSpan} className="px-3 py-2.5">
                      <span className="block h-4 w-full max-w-[40rem] rounded bg-surface-muted motion-safe:animate-pulse" />
                    </td>
                  </tr>
                ))
              : null}
          </tbody>
        </table>
      </div>
      {loading && !data ? (
        <p className="sr-only" role="status">
          {t("app.loading")}
        </p>
      ) : null}
      {data ? (
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
          <span>{t("table.total", { count: data.total })}</span>
          <nav aria-label={p.caption} className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={page <= 1}
              onClick={() => setPage((x) => x - 1)}
              aria-label={t("table.previous")}
            >
              {t("table.previous")}
            </Button>
            <span aria-current="page">{t("table.page", { page })}</span>
            <Button
              variant="secondary"
              size="sm"
              disabled={!data.hasMore}
              onClick={() => setPage((x) => x + 1)}
              aria-label={t("table.next")}
            >
              {t("table.next")}
            </Button>
          </nav>
        </div>
      ) : null}
      <Drawer
        open={Boolean(detail)}
        onOpenChange={(o) => !o && setDetail(null)}
        title={detail ? String(primary?.text?.(detail.data) ?? detail.externalId) : ""}
        closeLabel={t("action.close")}
        returnFocusTo={detailTrigger}
      >
        {detail ? <DetailView row={detail} columns={columns} /> : null}
      </Drawer>
    </div>
  );
}

const HIDDEN_KEYS = new Set([
  "owners",
  "credentials",
  "licenses",
  "policies",
  "servicePlans",
  "delegates",
  "libraries",
  "siteVersionPolicy",
  "evidenceTypes",
  "analyses",
  "methodsRegistered",
  "signInActivity",
  "versions",
]);

function DetailView({ row, columns }: { row: InventoryRow; columns: ColumnDef[] }) {
  const { t, tx } = useI18n();
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <span>
          {t("table.lastSeen")} <RelTime iso={row.lastSeenAt} />
        </span>
        {row.missingSince ? <Badge tone="warning">{t("table.missingSince")}</Badge> : null}
      </div>
      <dl className="grid grid-cols-1 gap-x-4 gap-y-2 text-sm sm:grid-cols-[minmax(8rem,auto)_1fr]">
        {columns.map((c) => (
          <React.Fragment key={c.key}>
            <dt className="font-medium text-muted-foreground">{t(c.label)}</dt>
            <dd className="min-w-0 break-words">
              <c.Cell d={row.data} />
            </dd>
          </React.Fragment>
        ))}
      </dl>
      {Object.entries(row.data)
        .filter(([k, v]) => HIDDEN_KEYS.has(k) && Array.isArray(v) && v.length)
        .map(([k, v]) => (
          <section key={k}>
            <h3 className="mb-1 text-sm font-semibold">
              {tx(`col.${k}` as MessageKey) === `col.${k}` ? k : tx(`col.${k}`)}
            </h3>
            <ul className="space-y-1 rounded-md border border-border bg-surface-muted p-2 text-xs">
              {(v as unknown[]).slice(0, 50).map((item, i) => (
                <li key={i} className="break-words font-mono">
                  {typeof item === "object"
                    ? Object.entries(item as Record<string, unknown>)
                        .filter(([, x]) => x !== null && x !== "" && !(Array.isArray(x) && !x.length))
                        .map(([a, b]) => `${a}: ${typeof b === "object" ? JSON.stringify(b) : String(b)}`)
                        .join(" | ")
                    : String(item)}
                </li>
              ))}
            </ul>
          </section>
        ))}
    </div>
  );
}
