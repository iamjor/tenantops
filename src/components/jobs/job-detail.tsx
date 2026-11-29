"use client";
import * as React from "react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert } from "@/components/ui/alert";
import { JobStateBadge } from "@/components/status";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { useFormat } from "@/components/format";
import { api, type ApiError } from "@/lib/api-client";
import { ReauthPanel } from "@/components/ops/reauth";
import { StepDetails, type StepDiagnostics } from "@/components/jobs/step-details";

type Step = {
  id: string;
  seq: number;
  key: string;
  label: string;
  state: string;
  /** Presentation state from stored evidence ("partial", "deferred") or the step state. */
  displayState?: string;
  attempts: number;
  externalRef: string | null;
  /** Numeric counters only (server-side projection). */
  detail: Record<string, unknown>;
  diagnostics?: StepDiagnostics | null;
  startedAt: string | null;
  finishedAt: string | null;
};
type Event = { id: number; at: string; level: string; message: string };
type Detail = {
  job: {
    id: string;
    type: string;
    state: string;
    attempts: number;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    correlationId: string;
    result: Record<string, unknown> | null;
    error: Record<string, unknown> | null;
    requestedVia: string;
    previewId: string | null;
    inputSummary: Record<string, unknown>;
    scopeHold?: boolean;
    scopeHoldAcknowledgedAt?: string | null;
    scopeHoldResolvedAt?: string | null;
  };
  steps: Step[];
  events: Event[];
};
const TERMINAL = ["succeeded", "partially_succeeded", "failed", "cancelled", "unknown_external_outcome"];
const COUNTERS = [
  "filesProcessed",
  "versionsProcessed",
  "versionsDeleted",
  "versionsFailed",
  "storageReleasedInBytes",
  "items",
  "polls",
];

/** Live job view via server-sent events; progress is shown only as Microsoft-reported counters. */
export function JobDetail({
  workspaceId,
  initial,
  recentReauth = false,
  identityKind = "local",
  entraStepUpAvailable = false,
}: {
  workspaceId: string;
  initial: Detail;
  recentReauth?: boolean;
  identityKind?: "local" | "entra";
  entraStepUpAvailable?: boolean;
}) {
  const { t } = useI18n();
  const [reauthed, setReauthed] = React.useState(recentReauth);
  const [needReauth, setNeedReauth] = React.useState(false);
  const [reconcileQueued, setReconcileQueued] = React.useState(false);
  const errText = useErrorText();
  const fmt = useFormat();
  const [d, setD] = React.useState(initial);
  const [events, setEvents] = React.useState<Event[]>(initial.events);
  const [live, setLive] = React.useState(false);
  const [error, setError] = React.useState<ApiError | null>(null);
  React.useEffect(() => {
    if (TERMINAL.includes(d.job.state)) return;
    const es = new EventSource(`/api/w/${workspaceId}/jobs/${d.job.id}/events`);
    es.onopen = () => setLive(true);
    es.addEventListener("update", (e) => {
      const next = JSON.parse((e as MessageEvent).data) as Detail;
      setD(next);
      if (next.events.length)
        setEvents((prev) =>
          [...prev, ...next.events.filter((x) => !prev.some((p) => p.id === x.id))].slice(-300),
        );
    });
    es.onerror = () => {
      es.close();
      setLive(false);
    };
    return () => es.close();
  }, [workspaceId, d.job.id, d.job.state]);
  const inProgress = ["running", "submitted_external", "verifying", "cancel_requested"].includes(d.job.state);
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{d.job.type}</CardTitle>
            <JobStateBadge state={d.job.state} />
            {live ? <span className="text-xs text-muted-foreground">{t("jobs.live")}</span> : null}
          </div>
          {!TERMINAL.includes(d.job.state) ? (
            <Button
              variant="secondary"
              size="sm"
              onClick={async () => {
                const r = await api(`/api/w/${workspaceId}/jobs/${d.job.id}/cancel`, { method: "POST" });
                if (!r.ok) setError(r.error);
              }}
            >
              {t("jobs.cancel")}
            </Button>
          ) : null}
        </CardHeader>
        <CardBody className="space-y-3 text-sm">
          <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
            <dt className="text-muted-foreground">{t("jobs.requested")}</dt>
            <dd>{fmt.dt(d.job.createdAt)}</dd>
            <dt className="text-muted-foreground">{t("jobs.finished")}</dt>
            <dd>{d.job.finishedAt ? fmt.dt(d.job.finishedAt) : "-"}</dd>
            <dt className="text-muted-foreground">{t("jobs.via")}</dt>
            <dd>{d.job.requestedVia}</dd>
            <dt className="text-muted-foreground">{t("jobs.attempts")}</dt>
            <dd>{d.job.attempts}</dd>
            <dt className="text-muted-foreground">{t("jobs.correlation")}</dt>
            <dd className="break-all font-mono text-xs">{d.job.correlationId}</dd>
          </dl>
          {inProgress ? (
            <p className="text-muted-foreground" role="status">
              {t("jobs.indeterminate")}
            </p>
          ) : null}
          <p className="text-xs text-muted-foreground">{t("jobs.cancelNote")}</p>
          {d.job.scopeHold && d.job.scopeHoldResolvedAt ? (
            <Alert tone="info">{t("jobs.scopeHoldResolved")}</Alert>
          ) : null}
          {d.job.scopeHold && !d.job.scopeHoldResolvedAt ? (
            <Alert tone="warning" title={t("jobs.scopeHoldTitle")}>
              <p>{t("jobs.scopeHoldBody")}</p>
              {d.job.scopeHoldAcknowledgedAt ? <p className="mt-1">{t("jobs.scopeHoldAcked")}</p> : null}
              {reconcileQueued ? (
                <p className="mt-1" role="status">
                  {t("jobs.scopeHoldReconcileQueued")}
                </p>
              ) : null}
              {needReauth && !reauthed ? (
                <div className="mt-2">
                  <ReauthPanel
                    kind={identityKind}
                    entraStepUpAvailable={entraStepUpAvailable}
                    returnTo={`/w/${workspaceId}/jobs/${d.job.id}`}
                    onDone={() => setReauthed(true)}
                  />
                </div>
              ) : (
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={async () => {
                      const r = await api(`/api/w/${workspaceId}/jobs/${d.job.id}/reconcile`, {
                        method: "POST",
                      });
                      if (r.ok) setReconcileQueued(true);
                      else setError(r.error);
                    }}
                  >
                    {t("jobs.scopeHoldReconcile")}
                  </Button>
                  {!d.job.scopeHoldAcknowledgedAt ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={async () => {
                        const r = await api(`/api/w/${workspaceId}/jobs/${d.job.id}/acknowledge`, {
                          method: "POST",
                        });
                        if (r.ok)
                          setD({
                            ...d,
                            job: { ...d.job, scopeHoldAcknowledgedAt: new Date().toISOString() },
                          });
                        else if (r.error.code === "reauth_required") setNeedReauth(true);
                        else setError(r.error);
                      }}
                    >
                      {t("jobs.scopeHoldAck")}
                    </Button>
                  ) : null}
                </div>
              )}
            </Alert>
          ) : null}
          {error ? (
            <Alert tone="danger" live>
              {errText(error)}
            </Alert>
          ) : null}
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t("jobs.steps")}</CardTitle>
        </CardHeader>
        <CardBody>
          <ol className="space-y-2 text-sm">
            {d.steps.map((s) => (
              <li key={s.id} className="rounded-md border border-border px-3 py-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="break-all font-medium">{s.label}</span>
                  <JobStateBadge state={s.displayState ?? s.state} />
                </div>
                {Object.entries(s.detail).some(([k]) => COUNTERS.includes(k)) ? (
                  <dl className="mt-1 flex flex-wrap gap-x-4 text-xs text-muted-foreground">
                    {Object.entries(s.detail)
                      .filter(([k, v]) => COUNTERS.includes(k) && v !== null && v !== undefined)
                      .map(([k, v]) => (
                        <div key={k} className="flex gap-1">
                          <dt>{k}:</dt>
                          <dd className="tabular-nums">
                            {k === "storageReleasedInBytes" ? fmt.bytes(Number(v)) : fmt.num(Number(v))}
                          </dd>
                        </div>
                      ))}
                  </dl>
                ) : null}
                <StepDetails
                  stepKey={s.key}
                  attempts={s.attempts}
                  correlationId={d.job.correlationId}
                  diagnostics={s.diagnostics}
                />
              </li>
            ))}
            {!d.steps.length ? <li className="text-muted-foreground">-</li> : null}
          </ol>
        </CardBody>
      </Card>
      {d.job.result || d.job.error ? (
        <Card>
          <CardHeader>
            <CardTitle>{t("jobs.result")}</CardTitle>
          </CardHeader>
          <CardBody>
            <pre className="max-h-96 overflow-auto rounded-md bg-surface-muted p-3 text-xs">
              {JSON.stringify(
                d.job.error ? { error: d.job.error, result: d.job.result } : d.job.result,
                null,
                2,
              )}
            </pre>
          </CardBody>
        </Card>
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle>{t("jobs.events")}</CardTitle>
        </CardHeader>
        <CardBody>
          <ol className="max-h-96 space-y-1 overflow-auto text-xs" aria-live="polite">
            {events.map((e) => (
              <li
                key={e.id}
                className={
                  e.level === "error" ? "text-danger" : e.level === "warn" ? "text-warning" : undefined
                }
              >
                <time className="mr-2 text-muted-foreground">{fmt.dt(e.at)}</time>
                {e.message}
              </li>
            ))}
          </ol>
        </CardBody>
      </Card>
    </div>
  );
}
