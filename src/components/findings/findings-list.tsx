"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { SeverityBadge } from "@/components/status";
import { RelTime } from "@/components/rel-time";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, query, type ApiError } from "@/lib/api-client";

type Finding = {
  id: string;
  kind: string;
  module: string;
  severity: string;
  status: string;
  subjectLabel: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  params: Record<string, unknown>;
};
const MODULES = [
  "overview",
  "licensing",
  "sharepoint",
  "intune",
  "entra",
  "groups",
  "exchange",
  "apps",
  "defender",
];

export function FindingsList({ workspaceId, canTask }: { workspaceId: string; canTask: boolean }) {
  const { t, tx, announce } = useI18n();
  const errText = useErrorText();
  const [module, setModule] = React.useState("");
  const [severity, setSeverity] = React.useState("");
  const [status, setStatus] = React.useState("active");
  const [items, setItems] = React.useState<Finding[] | null>(null);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [note, setNote] = React.useState<string | null>(null);
  const load = React.useCallback(async () => {
    const r = await api<{ items: Finding[] }>(
      `/api/w/${workspaceId}/findings${query({ module, severity, status, pageSize: 200 })}`,
    );
    if (r.ok) setItems(r.data.items);
    else setError(r.error);
  }, [workspaceId, module, severity, status]);
  useLoad(load);
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-3">
        {[
          {
            id: "f-mod",
            label: t("findings.module"),
            value: module,
            set: setModule,
            opts: MODULES.map((m) => [m, tx(`mod.${m}`)]),
          },
          {
            id: "f-sev",
            label: t("findings.severity"),
            value: severity,
            set: setSeverity,
            opts: ["critical", "high", "medium", "low", "info"].map((s) => [s, tx(`sev.${s}`)]),
          },
        ].map((f) => (
          <div key={f.id} className="flex flex-col gap-1">
            <label htmlFor={f.id} className="text-xs text-muted-foreground">
              {f.label}
            </label>
            <Select id={f.id} value={f.value} onChange={(e) => f.set(e.target.value)} className="h-9 w-auto">
              <option value="">{t("table.filterAll")}</option>
              {f.opts.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </Select>
          </div>
        ))}
        <div className="flex flex-col gap-1">
          <label htmlFor="f-status" className="text-xs text-muted-foreground">
            {t("findings.status")}
          </label>
          <Select
            id="f-status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className="h-9 w-auto"
          >
            <option value="active">
              {t("fstatus.open")} + {t("fstatus.acknowledged")}
            </option>
            <option value="open">{t("fstatus.open")}</option>
            <option value="acknowledged">{t("fstatus.acknowledged")}</option>
            <option value="resolved">{t("fstatus.resolved")}</option>
          </Select>
        </div>
      </div>
      {error ? (
        <Alert tone="danger" live>
          {errText(error)}
        </Alert>
      ) : null}
      {note ? (
        <Alert tone="success" live>
          {note}
        </Alert>
      ) : null}
      <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
        {(items ?? []).map((f) => (
          <li key={f.id} className="flex flex-wrap items-start justify-between gap-3 px-4 py-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <SeverityBadge severity={f.severity} />
                <span className="font-medium">{tx(`fk.${f.kind}`)}</span>
                <span className="text-xs text-muted-foreground">{tx(`mod.${f.module}`)}</span>
              </div>
              <p className="text-sm">{f.subjectLabel ?? "-"}</p>
              <p className="text-xs text-muted-foreground">
                {t("findings.firstSeen")}: <RelTime iso={f.firstSeenAt} /> | {tx(`fstatus.${f.status}`)}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {f.status !== "resolved" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    const r = await api(`/api/w/${workspaceId}/findings/${f.id}`, {
                      method: "PATCH",
                      body: { status: f.status === "open" ? "acknowledged" : "open" },
                    });
                    if (!r.ok) return setError(r.error);
                    void load();
                  }}
                >
                  {f.status === "open" ? t("action.acknowledge") : t("action.reopen")}
                </Button>
              ) : null}
              {canTask && f.status !== "resolved" ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={async () => {
                    const r = await api<{ deduplicated: boolean }>(
                      `/api/w/${workspaceId}/findings/${f.id}/task`,
                      { body: { visibility: "shared" } },
                    );
                    if (!r.ok) return setError(r.error);
                    const text = r.data.deduplicated ? t("findings.taskExists") : t("findings.taskCreated");
                    setNote(text);
                    announce(text);
                  }}
                >
                  {t("action.createTask")}
                </Button>
              ) : null}
            </div>
          </li>
        ))}
        {items && !items.length ? (
          <li className="px-4 py-8 text-center text-sm text-muted-foreground">{t("misc.none")}</li>
        ) : null}
      </ul>
    </div>
  );
}
