"use client";
import * as React from "react";
import Link from "next/link";
import { JobStateBadge } from "@/components/status";
import { RelTime } from "@/components/rel-time";
import { useI18n } from "@/components/providers";
import { api } from "@/lib/api-client";

type Job = {
  id: string;
  type: string;
  state: string;
  createdAt: string;
  finishedAt: string | null;
  requestedVia: string;
};

export function JobsList({ workspaceId }: { workspaceId: string }) {
  const { t } = useI18n();
  const [items, setItems] = React.useState<Job[] | null>(null);
  React.useEffect(() => {
    const load = () =>
      api<{ items: Job[] }>(`/api/w/${workspaceId}/jobs`).then((r) => r.ok && setItems(r.data.items));
    void load();
    const id = setInterval(load, 5000);
    return () => clearInterval(id);
  }, [workspaceId]);
  return (
    <div
      className="relative overflow-x-auto rounded-lg border border-border bg-surface"
      role="region"
      aria-label={t("jobs.title")}
      tabIndex={0}
    >
      <table className="w-full min-w-[560px] text-sm">
        <caption className="sr-only">{t("jobs.title")}</caption>
        <thead className="bg-surface-muted text-left">
          <tr>
            <th scope="col" className="px-3 py-2">
              {t("jobs.type")}
            </th>
            <th scope="col" className="px-3 py-2">
              {t("jobs.state")}
            </th>
            <th scope="col" className="px-3 py-2">
              {t("jobs.requested")}
            </th>
            <th scope="col" className="px-3 py-2">
              {t("jobs.finished")}
            </th>
            <th scope="col" className="px-3 py-2">
              {t("jobs.via")}
            </th>
          </tr>
        </thead>
        <tbody>
          {(items ?? []).map((j) => (
            <tr key={j.id} className="border-t border-border">
              <td className="px-3 py-2">
                <Link href={`/w/${workspaceId}/jobs/${j.id}`}>{j.type}</Link>
              </td>
              <td className="px-3 py-2">
                <JobStateBadge state={j.state} />
              </td>
              <td className="px-3 py-2">
                <RelTime iso={j.createdAt} />
              </td>
              <td className="px-3 py-2">
                <RelTime iso={j.finishedAt} />
              </td>
              <td className="px-3 py-2">{j.requestedVia}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
