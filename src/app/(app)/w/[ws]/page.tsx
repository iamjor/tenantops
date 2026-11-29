import Link from "next/link";
import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { dashboardData } from "@/server/web/dashboard";
import { translate, type MessageKey } from "@/lib/i18n";
import { formatNumber } from "@/lib/time";
import { PageHeader } from "@/components/page-header";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { ActionButton } from "@/components/action-button";
import { CapabilityBadge, JobStateBadge, SeverityBadge } from "@/components/status";
import { RelTime } from "@/components/rel-time";

export const metadata = { title: "Dashboard" };

export default async function Dashboard({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  const t = (k: MessageKey, p?: Record<string, string | number>) => translate(locale, k, p);
  if (!access.capabilities.has("tenant.read"))
    return (
      <Alert tone="info" title={t("state.forbidden")}>
        {t("state.forbiddenHint")}
      </Alert>
    );
  const d = await dashboardData(actor, access);
  const canScan = access.capabilities.has("scans.run");
  const isDemo = access.workspace.mode === "demo";
  const unavailable = <p className="text-sm text-muted-foreground">{t("misc.notAvailable")}</p>;
  return (
    <>
      <PageHeader
        title={t("dash.title")}
        intro={t("dash.intro")}
        actions={
          canScan && d?.configured ? (
            <ActionButton path={`/api/w/${ws}/refresh`} label="dash.refreshAll" workspaceId={ws} />
          ) : null
        }
      />
      {!d?.configured ? (
        <Card className="mb-5">
          <CardBody className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm">{t("dash.noConnection")}</p>
            <div className="flex flex-wrap gap-2">
              {isDemo && canScan ? (
                <ActionButton
                  path={`/api/w/${ws}/demo`}
                  label="dash.loadDemo"
                  variant="primary"
                  workspaceId={ws}
                />
              ) : null}
              {!isDemo ? (
                <Link
                  href={`/w/${ws}/connection`}
                  className="inline-flex h-8 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground no-underline hover:bg-primary-hover"
                >
                  {t("dash.configure")}
                </Link>
              ) : null}
            </div>
          </CardBody>
        </Card>
      ) : null}
      {d ? (
        <div className="grid gap-4 lg:grid-cols-3">
          <Card>
            <CardHeader>
              <CardTitle>{t("dash.serviceHealth")}</CardTitle>
            </CardHeader>
            <CardBody className="space-y-2 text-sm">
              {d.services ? (
                <>
                  <div className="flex flex-wrap gap-2">
                    <Badge tone="success">
                      {t("dash.operational", {
                        count: d.services.filter((s) => s.data.status === "serviceOperational").length,
                      })}
                    </Badge>
                    {d.services.some((s) => s.data.status !== "serviceOperational") ? (
                      <Badge tone="warning">
                        {t("dash.degraded", {
                          count: d.services.filter((s) => s.data.status !== "serviceOperational").length,
                        })}
                      </Badge>
                    ) : null}
                  </div>
                  {d.issues && d.issues.length ? (
                    <ul className="space-y-1">
                      {d.issues.slice(0, 4).map((i) => (
                        <li key={i.externalId} className="flex items-start gap-2">
                          <Badge tone={i.data.classification === "incident" ? "danger" : "info"}>
                            {String(i.data.service)}
                          </Badge>
                          <span>{String(i.data.title)}</span>
                        </li>
                      ))}
                    </ul>
                  ) : d.issues ? (
                    <p className="text-muted-foreground">{t("dash.noIssues")}</p>
                  ) : null}
                </>
              ) : (
                unavailable
              )}
            </CardBody>
          </Card>
          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle>{t("dash.urgent")}</CardTitle>
              <Link href={`/w/${ws}/findings`} className="text-sm">
                {t("dash.viewAll")}
              </Link>
            </CardHeader>
            <CardBody>
              {d.urgent.length ? (
                <ul className="divide-y divide-border text-sm">
                  {d.urgent.map((f) => (
                    <li key={f.id} className="flex flex-wrap items-center gap-2 py-2">
                      <SeverityBadge severity={f.severity} />
                      <span className="font-medium">{translate(locale, `fk.${f.kind}`)}</span>
                      <span className="text-muted-foreground">{f.subjectLabel ?? ""}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">{t("misc.none")}</p>
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("dash.licenses")}</CardTitle>
              <Link href={`/w/${ws}/licenses`} className="text-sm">
                {t("dash.viewAll")}
              </Link>
            </CardHeader>
            <CardBody className="space-y-3 text-sm">
              {d.skus
                ? d.skus.map((s) => {
                    const enabled = Number(s.enabled ?? 0);
                    const consumed = Number(s.consumedUnits ?? 0);
                    const pct = enabled ? Math.min(100, Math.round((consumed / enabled) * 100)) : 100;
                    return (
                      <div key={String(s.skuId)}>
                        <div className="flex justify-between gap-2">
                          <span className="font-medium">{String(s.skuPartNumber)}</span>
                          <span
                            className={
                              Number(s.available) <= 0 ? "font-semibold text-danger" : "text-muted-foreground"
                            }
                          >
                            {t("dash.seatsLeft", {
                              available: formatNumber(Number(s.available), locale),
                              enabled: formatNumber(enabled, locale),
                            })}
                          </span>
                        </div>
                        <div
                          className="mt-1 h-2 rounded bg-neutral-bg"
                          role="img"
                          aria-label={`${String(s.skuPartNumber)}: ${consumed}/${enabled}`}
                        >
                          <div
                            className={`h-2 rounded ${pct >= 100 ? "bg-danger" : pct >= 90 ? "bg-warning" : "bg-primary"}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    );
                  })
                : unavailable}
            </CardBody>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("dash.storage")}</CardTitle>
              <Link href={`/w/${ws}/sharepoint`} className="text-sm">
                {t("dash.viewAll")}
              </Link>
            </CardHeader>
            <CardBody className="space-y-2 text-sm">
              {d.storage
                ? d.storage.map((s) => (
                    <div key={String(s.url)} className="flex justify-between gap-2">
                      <span className="truncate">{String(s.title)}</span>
                      <Badge
                        tone={
                          Number(s.usedPercent) >= 98
                            ? "danger"
                            : Number(s.usedPercent) >= d.warnPercent
                              ? "warning"
                              : "neutral"
                        }
                      >
                        {formatNumber(Number(s.usedPercent), locale, { maximumFractionDigits: 1 })}%
                      </Badge>
                    </div>
                  ))
                : unavailable}
            </CardBody>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("dash.compliance")}</CardTitle>
              <Link href={`/w/${ws}/devices`} className="text-sm">
                {t("dash.viewAll")}
              </Link>
            </CardHeader>
            <CardBody className="text-sm">
              {d.devices ? (
                <p>
                  {t("dash.devicesCompliant", {
                    compliant: d.devices.filter((c) => c === "compliant").length,
                    total: d.devices.length,
                    unknown: d.devices.filter((c) => c === "unknown").length,
                  })}
                </p>
              ) : (
                unavailable
              )}
            </CardBody>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("dash.credentials")}</CardTitle>
              <Link href={`/w/${ws}/apps`} className="text-sm">
                {t("dash.viewAll")}
              </Link>
            </CardHeader>
            <CardBody className="space-y-2 text-sm">
              {d.apps ? (
                d.apps.length ? (
                  d.apps.map((a) => (
                    <div key={String(a.id)} className="flex justify-between gap-2">
                      <span className="truncate">{String(a.displayName)}</span>
                      <RelTime iso={String(a.nextExpiry)} />
                    </div>
                  ))
                ) : (
                  <p className="text-muted-foreground">{t("misc.none")}</p>
                )
              ) : (
                unavailable
              )}
            </CardBody>
          </Card>
          <Card className="lg:col-span-2">
            <CardHeader>
              <CardTitle>{t("dash.coverage")}</CardTitle>
              <Link href={`/w/${ws}/connection`} className="text-sm">
                {t("conn.matrix")}
              </Link>
            </CardHeader>
            <CardBody>
              <ul className="grid gap-2 sm:grid-cols-2">
                {d.coverage.map((m) => {
                  const ok = m.sources.filter((s) => s.lastSuccessAt && s.lastStatus === "complete").length;
                  const worst = m.sources.find((s) => s.capability !== "available")?.capability;
                  return (
                    <li
                      key={m.module}
                      className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2 text-sm"
                    >
                      <span className="font-medium">{translate(locale, `mod.${m.module}`)}</span>
                      <span className="flex items-center gap-2">
                        <span className="tabular-nums text-muted-foreground">
                          {ok}/{m.sources.length}
                        </span>
                        {worst ? <CapabilityBadge state={worst} /> : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </CardBody>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("dash.jobs")}</CardTitle>
              <Link href={`/w/${ws}/jobs`} className="text-sm">
                {t("dash.viewAll")}
              </Link>
            </CardHeader>
            <CardBody>
              <ul className="space-y-2 text-sm">
                {d.jobs.map((j) => (
                  <li key={j.id} className="flex items-center justify-between gap-2">
                    <Link href={`/w/${ws}/jobs/${j.id}`} className="truncate">
                      {j.type}
                    </Link>
                    <JobStateBadge state={j.state} />
                  </li>
                ))}
              </ul>
            </CardBody>
          </Card>
        </div>
      ) : null}
    </>
  );
}
