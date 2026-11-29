"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Alert } from "@/components/ui/alert";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { useFormat } from "@/components/format";
import { api, type ApiError } from "@/lib/api-client";
import type { InventoryRow } from "./inventory-table";

/** Mirrors DEEP_SCAN_LIMITS and VERSION_SCAN_BUDGET (src/server/microsoft/collectors/deep-scan.ts). */
const LIMITS = { sites: 5, drives: 10, versionPages: 5, budgetMinutes: 4, executions: 3 };
const FILE_BUDGETS = [1000, 5000, 10000, 25000, 50000];
const runsFor = (files: number) => Math.min(60, 3 + Math.ceil(files / 1000) * 2);

type Storage = {
  source: "admin" | "report";
  usedBytes: number | null;
  asOf: string | null;
  fileCount?: number | null;
};

/**
 * Scope, estimate and limits shown before an operator queues a deep scan for selected Graph sites.
 * The experimental recycle bin read needs an explicit acknowledgment of the beta limitation; it is
 * off unless the box is checked for this scan.
 */
export function DeepScanDialog({
  kind,
  open,
  onClose,
  rows,
  workspaceId,
}: {
  kind: "file_versions" | "recycle_beta";
  open: boolean;
  onClose: () => void;
  rows: InventoryRow[];
  workspaceId: string;
}) {
  const { t } = useI18n();
  const fmt = useFormat();
  const errText = useErrorText();
  const router = useRouter();
  const [ack, setAck] = React.useState(false);
  const [budget, setBudget] = React.useState(FILE_BUDGETS[0]!);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<ApiError | null>(null);
  const ackId = React.useId();
  const sites = rows.filter((r) => typeof r.data.id === "string");
  const tooMany = sites.length > LIMITS.sites;
  const beta = kind === "recycle_beta";
  const close = () => {
    setAck(false);
    setError(null);
    onClose();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && close()}
      title={t(beta ? "deep.recycle.title" : "deep.versions.title")}
      closeLabel={t("action.close")}
      wide
    >
      <div className="space-y-3 text-sm">
        {beta ? (
          <Alert tone="warning" title={t("deep.recycle.betaTitle")}>
            {t("deep.recycle.betaBody")}
          </Alert>
        ) : (
          <Alert tone="info">{t("deep.versions.body")}</Alert>
        )}
        <section aria-labelledby={`${ackId}-scope`}>
          <h3 id={`${ackId}-scope`} className="font-semibold">
            {t("deep.scope", { count: sites.length, max: LIMITS.sites })}
          </h3>
          <ul className="mt-1 space-y-1">
            {sites.slice(0, LIMITS.sites + 2).map((r) => {
              const st = (r.data.storage ?? null) as Storage | null;
              const usage = (r.data.usageReport ?? null) as { fileCount: number; asOf: string | null } | null;
              return (
                <li key={r.externalId} className="rounded border border-border px-2 py-1">
                  <span className="font-medium">{String(r.data.displayName ?? r.data.webUrl ?? "-")}</span>
                  <span className="block text-xs text-muted-foreground">
                    {st?.usedBytes != null
                      ? t("deep.estimateStorage", {
                          size: fmt.bytes(st.usedBytes),
                          source: t(st.source === "admin" ? "sp.src.admin" : "sp.src.report"),
                        })
                      : t("deep.estimateStorageUnknown")}
                    {" · "}
                    {usage?.fileCount != null
                      ? t("deep.estimateFiles", { count: fmt.num(usage.fileCount), date: usage.asOf ?? "-" })
                      : t("deep.estimateFilesUnknown")}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
        <p className="text-xs text-muted-foreground">
          {beta
            ? t("deep.recycle.limits", { sites: LIMITS.sites })
            : t("deep.versions.limits", {
                sites: LIMITS.sites,
                drives: LIMITS.drives,
                files: fmt.num(budget),
                pages: LIMITS.versionPages,
              })}{" "}
          {t("deep.continuation", {
            minutes: LIMITS.budgetMinutes,
            executions: beta ? LIMITS.executions : runsFor(budget),
          })}
        </p>
        {!beta ? (
          <div className="flex flex-col gap-1">
            <label htmlFor={`${ackId}-budget`} className="text-xs font-medium">
              {t("deep.budget")}
            </label>
            <select
              id={`${ackId}-budget`}
              className="h-9 w-auto max-w-xs rounded-md border border-border bg-surface px-2 text-sm"
              value={budget}
              onChange={(e) => setBudget(Number(e.target.value))}
            >
              {FILE_BUDGETS.map((b) => (
                <option key={b} value={b}>
                  {t("deep.budgetOption", { files: fmt.num(b), runs: runsFor(b) })}
                </option>
              ))}
            </select>
            <span className="text-xs text-muted-foreground">{t("deep.budgetNote")}</span>
          </div>
        ) : null}
        {tooMany ? <Alert tone="warning">{t("deep.tooMany", { max: LIMITS.sites })}</Alert> : null}
        {beta ? (
          <label htmlFor={ackId} className="flex items-start gap-2">
            <input
              id={ackId}
              type="checkbox"
              className="mt-0.5 size-4 accent-[var(--primary)]"
              checked={ack}
              onChange={(e) => setAck(e.target.checked)}
            />
            <span>{t("deep.recycle.ack")}</span>
          </label>
        ) : null}
        {error ? (
          <Alert tone="danger" live>
            {errText(error)}
          </Alert>
        ) : null}
        <Button
          disabled={busy || tooMany || sites.length === 0 || (beta && !ack)}
          onClick={async () => {
            setBusy(true);
            setError(null);
            const r = await api<{ jobId: string }>(`/api/w/${workspaceId}/deep-scan`, {
              body: {
                kind,
                siteIds: sites.map((x) => String(x.data.id)),
                ...(beta ? { acknowledgeExperimental: true } : { maxFiles: budget }),
              },
            });
            setBusy(false);
            if (!r.ok) return setError(r.error);
            router.push(`/w/${workspaceId}/jobs/${r.data.jobId}`);
          }}
        >
          {t(beta ? "deep.recycle.submit" : "deep.versions.submit")}
        </Button>
      </div>
    </Dialog>
  );
}
