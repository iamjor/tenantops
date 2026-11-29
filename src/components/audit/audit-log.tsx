"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/components/providers";
import { useFormat } from "@/components/format";
import { api, query } from "@/lib/api-client";

type Ev = {
  id: number;
  at: string;
  actorType: string;
  actorName: string | null;
  action: string;
  targetType: string | null;
  targetId: string | null;
  result: string;
  detail: Record<string, unknown>;
};

export function AuditLog({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n();
  const fmt = useFormat();
  const [items, setItems] = React.useState<Ev[]>([]);
  const [done, setDone] = React.useState(false);
  const load = React.useCallback(
    async (before?: number) => {
      const r = await api<{ items: Ev[] }>(`/api/w/${workspaceId}/audit${query({ before, limit: 100 })}`);
      if (!r.ok) return;
      setItems((x) => (before ? [...x, ...r.data.items] : r.data.items));
      if (r.data.items.length < 100) setDone(true);
    },
    [workspaceId],
  );
  useLoad(load);
  return (
    <div className="space-y-3">
      <div
        className="relative overflow-x-auto rounded-lg border border-border bg-surface"
        role="region"
        aria-label={t("aud.title")}
        tabIndex={0}
      >
        <table className="w-full min-w-[760px] text-sm">
          <caption className="sr-only">{t("aud.title")}</caption>
          <thead className="bg-surface-muted text-left">
            <tr>
              {(["aud.time", "aud.actor", "aud.action", "aud.target", "aud.result"] as const).map((k) => (
                <th key={k} scope="col" className="px-3 py-2">
                  {t(k)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.map((e) => (
              <tr key={e.id} className="border-t border-border align-top">
                <td className="whitespace-nowrap px-3 py-2">{fmt.dt(e.at)}</td>
                <td className="px-3 py-2">
                  {e.actorName ?? "-"} <span className="text-xs text-muted-foreground">({e.actorType})</span>
                </td>
                <td className="px-3 py-2">
                  <code className="text-xs">{e.action}</code>
                </td>
                <td className="break-all px-3 py-2 text-xs">
                  {e.targetType ? `${e.targetType}:${e.targetId ?? ""}` : "-"}
                </td>
                <td className="px-3 py-2">
                  <Badge
                    tone={e.result === "success" ? "success" : e.result === "denied" ? "warning" : "danger"}
                  >
                    {e.result}
                  </Badge>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!done && items.length ? (
        <Button variant="secondary" onClick={() => void load(items[items.length - 1]!.id)}>
          {t("aud.older")}
        </Button>
      ) : null}
    </div>
  );
}
