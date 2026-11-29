"use client";
import * as React from "react";
import Link from "next/link";
import { Activity, Pause, Play, PlugZap, Power, RefreshCw, TestTube } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { RelTime } from "@/components/rel-time";
import { SectionNav } from "@/components/section-nav";
import { ReauthPanel } from "@/components/ops/reauth";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, type ApiError } from "@/lib/api-client";
import { useLoad } from "@/lib/use-load";

type InputField = {
  name: string;
  label: string;
  type: "string" | "number" | "boolean" | "enum";
  required: boolean;
  maxLength?: number;
  min?: number;
  max?: number;
  options?: string[];
};
type Connection = {
  id: string;
  name: string;
  baseUrl: string;
  webhookPrefix: string;
  healthPath: string;
  authHeaderName: string;
  secretStored: boolean;
  secretHint: string | null;
  enabled: boolean;
  lastTestAt: string | null;
  lastTestResult: string | null;
  version: number;
};
type Binding = {
  id: string;
  connectionId: string;
  name: string;
  description: string | null;
  kind: "report" | "findings_summary" | "tasks";
  webhookPath: string;
  inputFields: InputField[];
  contextSource: "none" | "findings" | "licenses";
  idempotent: boolean;
  timeoutSeconds: number;
  status: "active" | "paused" | "disabled";
  schedule: { enabled: boolean; mode: "interval" | "daily"; intervalHours?: number; time?: string } | null;
  scheduleNextAt: string | null;
  version: number;
};
type Run = {
  id: string;
  bindingId: string;
  trigger: "manual" | "test" | "schedule";
  state: string;
  correlationId: string;
  httpStatus: number | null;
  errorCode: string | null;
  attempts: number;
  output: Record<string, unknown> | null;
  createdAt: string;
  finishedAt: string | null;
  acknowledgedAt: string | null;
};
type Overview = {
  canRun: boolean;
  canManage: boolean;
  timezone: string;
  connections: Connection[];
  bindings: Binding[];
  runs: Run[];
};

const STATE_TONE: Record<string, "success" | "warning" | "danger" | "info" | "neutral"> = {
  completed: "success",
  queued: "info",
  dispatching: "info",
  uncertain: "warning",
  failed: "danger",
  refused: "danger",
  cancelled: "neutral",
};

/**
 * Automation center: outbound n8n workflow bindings (docs/guides/automations.md). TenantOps owns
 * run requests, authority checks, schedules and history; n8n runs the workflow. Nothing here can
 * approve or execute tenant changes.
 */
export function AutomationCenter({
  workspaceId,
  recentReauth,
  identityKind,
  entraStepUpAvailable,
}: {
  workspaceId: string;
  recentReauth: boolean;
  identityKind: "local" | "entra";
  entraStepUpAvailable: boolean;
}) {
  const { t, announce } = useI18n();
  const errText = useErrorText();
  const [data, setData] = React.useState<Overview | null>(null);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [reauthed, setReauthed] = React.useState(recentReauth);
  const [editConn, setEditConn] = React.useState<Connection | "new" | null>(null);
  const [editBinding, setEditBinding] = React.useState<Binding | "new" | null>(null);
  const [runFor, setRunFor] = React.useState<{ binding: Binding; test: boolean; key: string } | null>(null);
  const [message, setMessage] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    const r = await api<Overview>(`/api/w/${workspaceId}/automations`);
    if (r.ok) setData(r.data);
    else setError(r.error);
  }, [workspaceId]);
  useLoad(load);
  const active = data?.runs.some((r) => r.state === "queued" || r.state === "dispatching");
  React.useEffect(() => {
    if (!active) return;
    const id = setInterval(() => void load(), 3000);
    return () => clearInterval(id);
  }, [active, load]);

  const handle = (e: ApiError) => {
    if (e.code === "reauth_required") setReauthed(false);
    setError(e);
  };
  const call = async (path: string, body: unknown, done: string) => {
    const r = await api(path, { body });
    if (!r.ok) return handle(r.error);
    setError(null);
    setMessage(done);
    announce(done);
    await load();
  };
  const bindingName = (id: string) => data?.bindings.find((b) => b.id === id)?.name ?? id.slice(0, 8);

  return (
    <div className="space-y-6">
      <SectionNav
        label={t("docs.onThisPage")}
        items={[
          { id: "directions", label: t("auto.directions") },
          { id: "connections", label: t("auto.connections") },
          { id: "workflows", label: t("auto.workflows") },
          { id: "runs", label: t("auto.runs") },
        ]}
      />
      <Card id="directions" className="scroll-mt-20">
        <CardHeader>
          <CardTitle>{t("auto.directions")}</CardTitle>
        </CardHeader>
        <CardBody className="grid gap-3 text-sm md:grid-cols-2">
          <div className="space-y-1">
            <p className="font-semibold">{t("auto.outboundTitle")}</p>
            <p className="text-muted-foreground">{t("auto.outboundBody")}</p>
          </div>
          <div className="space-y-1">
            <p className="font-semibold">{t("auto.inboundTitle")}</p>
            <p className="text-muted-foreground">{t("auto.inboundBody")}</p>
          </div>
          <Alert tone="warning" className="md:col-span-2">
            {t("auto.safetyNote")}{" "}
            <Link href="/docs/guides/automations" className="underline underline-offset-2">
              {t("auto.readGuide")}
            </Link>
          </Alert>
        </CardBody>
      </Card>

      {!reauthed ? (
        <Card>
          <CardBody>
            <ReauthPanel
              kind={identityKind}
              entraStepUpAvailable={entraStepUpAvailable}
              returnTo={`/w/${workspaceId}/automations`}
              onDone={() => setReauthed(true)}
            />
          </CardBody>
        </Card>
      ) : null}
      {error ? (
        <Alert tone="danger" live>
          {errText(error)}
        </Alert>
      ) : null}
      {message ? (
        <Alert tone="success" live>
          {message}
        </Alert>
      ) : null}

      <Card id="connections" className="scroll-mt-20">
        <CardHeader>
          <div>
            <CardTitle>{t("auto.connections")}</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">{t("auto.connectionsIntro")}</p>
          </div>
          {data?.canManage ? (
            <Button size="sm" variant="secondary" onClick={() => setEditConn("new")} disabled={!reauthed}>
              {t("auto.addConnection")}
            </Button>
          ) : null}
        </CardHeader>
        <CardBody>
          {data?.connections.length ? (
            <ul className="divide-y divide-border text-sm">
              {data.connections.map((c) => (
                <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-2">
                  <div className="min-w-0 space-y-0.5">
                    <p className="font-medium">
                      {c.name} {c.enabled ? null : <Badge tone="neutral">{t("auto.disabled")}</Badge>}
                    </p>
                    <p className="break-all text-xs text-muted-foreground">
                      {c.baseUrl}/{c.webhookPrefix}/... | {c.authHeaderName}:{" "}
                      {c.secretStored
                        ? t("auto.secretStored", { hint: c.secretHint ?? "" })
                        : t("auto.secretMissing")}
                    </p>
                    {c.lastTestAt ? (
                      <p className="text-xs text-muted-foreground">
                        {t("auto.lastTest")}:{" "}
                        {t(`auto.test.${c.lastTestResult === "reachable" ? "reachable" : "failed"}`)} (
                        {c.lastTestResult}) <RelTime iso={c.lastTestAt} />
                      </p>
                    ) : null}
                  </div>
                  {data.canManage ? (
                    <div className="flex flex-wrap gap-1">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={!reauthed}
                        onClick={() =>
                          call(
                            `/api/w/${workspaceId}/automations/connections/${c.id}/test`,
                            {},
                            t("auto.testDone"),
                          )
                        }
                      >
                        <PlugZap aria-hidden />
                        {t("auto.testConnection")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={!reauthed} onClick={() => setEditConn(c)}>
                        {t("action.edit")}
                      </Button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t("auto.noConnections")}</p>
          )}
        </CardBody>
      </Card>

      <Card id="workflows" className="scroll-mt-20">
        <CardHeader>
          <div>
            <CardTitle>{t("auto.workflows")}</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">
              {t("auto.workflowsIntro", { tz: data?.timezone ?? "" })}
            </p>
          </div>
          {data?.canManage && data.connections.length ? (
            <Button size="sm" variant="secondary" onClick={() => setEditBinding("new")} disabled={!reauthed}>
              {t("auto.addWorkflow")}
            </Button>
          ) : null}
        </CardHeader>
        <CardBody>
          {data?.bindings.length ? (
            <ul className="space-y-3">
              {data.bindings.map((b) => (
                <li key={b.id} className="space-y-2 rounded-md border border-border p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="font-semibold">{b.name}</p>
                    <Badge
                      tone={b.status === "active" ? "success" : b.status === "paused" ? "warning" : "neutral"}
                    >
                      {t(`auto.status.${b.status}`)}
                    </Badge>
                    <Badge tone="info">{t(`auto.kind.${b.kind}`)}</Badge>
                  </div>
                  {b.description ? <p className="text-muted-foreground">{b.description}</p> : null}
                  <p className="text-xs text-muted-foreground">
                    {t("auto.path")}: {b.webhookPath} | {t("auto.timeout")}: {b.timeoutSeconds}s |{" "}
                    {b.idempotent ? t("auto.idempotent") : t("auto.notIdempotent")} |{" "}
                    {b.schedule?.enabled
                      ? b.schedule.mode === "interval"
                        ? t("auto.everyHours", { hours: b.schedule.intervalHours ?? 0 })
                        : t("auto.dailyAt", { time: b.schedule.time ?? "" })
                      : t("auto.noSchedule")}
                    {b.scheduleNextAt ? (
                      <>
                        {" "}
                        | {t("auto.nextRun")} <RelTime iso={b.scheduleNextAt} />
                      </>
                    ) : null}
                  </p>
                  <div className="flex flex-wrap gap-1">
                    {data.canRun ? (
                      <>
                        <Button
                          size="sm"
                          disabled={!reauthed || b.status !== "active"}
                          onClick={() => setRunFor({ binding: b, test: false, key: crypto.randomUUID() })}
                        >
                          <Play aria-hidden />
                          {t("auto.run")}
                        </Button>
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!reauthed || b.status === "disabled"}
                          onClick={() => setRunFor({ binding: b, test: true, key: crypto.randomUUID() })}
                        >
                          <TestTube aria-hidden />
                          {t("auto.testRun")}
                        </Button>
                      </>
                    ) : null}
                    {data.canManage ? (
                      <>
                        {b.status !== "active" ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!reauthed}
                            onClick={() =>
                              call(
                                `/api/w/${workspaceId}/automations/bindings/${b.id}/status`,
                                { status: "active" },
                                t("action.saved"),
                              )
                            }
                          >
                            <Activity aria-hidden />
                            {t("auto.activate")}
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!reauthed}
                            onClick={() =>
                              call(
                                `/api/w/${workspaceId}/automations/bindings/${b.id}/status`,
                                { status: "paused" },
                                t("action.saved"),
                              )
                            }
                          >
                            <Pause aria-hidden />
                            {t("auto.pause")}
                          </Button>
                        )}
                        {b.status !== "disabled" ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!reauthed}
                            onClick={() =>
                              call(
                                `/api/w/${workspaceId}/automations/bindings/${b.id}/status`,
                                { status: "disabled" },
                                t("action.saved"),
                              )
                            }
                          >
                            <Power aria-hidden />
                            {t("auto.disable")}
                          </Button>
                        ) : null}
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!reauthed}
                          onClick={() => setEditBinding(b)}
                        >
                          {t("action.edit")}
                        </Button>
                      </>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{t("auto.noWorkflows")}</p>
          )}
        </CardBody>
      </Card>

      <Card id="runs" className="scroll-mt-20">
        <CardHeader>
          <div>
            <CardTitle>{t("auto.runs")}</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">{t("auto.runsIntro")}</p>
          </div>
          <Button size="sm" variant="ghost" onClick={() => void load()}>
            <RefreshCw aria-hidden />
            {t("table.reload")}
          </Button>
        </CardHeader>
        <CardBody className="p-0">
          <div className="relative overflow-x-auto" role="region" aria-label={t("auto.runs")} tabIndex={0}>
            <table className="w-full min-w-[760px] text-sm">
              <thead className="bg-surface-muted text-left">
                <tr>
                  <th scope="col" className="px-3 py-2">
                    {t("auto.col.time")}
                  </th>
                  <th scope="col" className="px-3 py-2">
                    {t("auto.col.workflow")}
                  </th>
                  <th scope="col" className="px-3 py-2">
                    {t("auto.col.trigger")}
                  </th>
                  <th scope="col" className="px-3 py-2">
                    {t("auto.col.state")}
                  </th>
                  <th scope="col" className="px-3 py-2">
                    {t("auto.col.detail")}
                  </th>
                  <th scope="col" className="px-3 py-2">
                    {t("auto.col.correlation")}
                  </th>
                  <th scope="col" className="px-3 py-2">
                    <span className="sr-only">{t("auto.col.actions")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data?.runs.map((r) => (
                  <tr key={r.id} className="border-t border-border align-top">
                    <td className="px-3 py-2">
                      <RelTime iso={r.createdAt} />
                    </td>
                    <td className="px-3 py-2">{bindingName(r.bindingId)}</td>
                    <td className="px-3 py-2">{t(`auto.trigger.${r.trigger}`)}</td>
                    <td className="px-3 py-2">
                      <Badge tone={STATE_TONE[r.state] ?? "neutral"}>
                        {t(`auto.state.${r.state}` as never)}
                      </Badge>
                      {r.acknowledgedAt ? (
                        <p className="mt-1 text-xs text-muted-foreground">{t("auto.acknowledged")}</p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2 text-xs">
                      {r.httpStatus ? `HTTP ${r.httpStatus} ` : ""}
                      {r.errorCode ? <code className="break-all">{r.errorCode}</code> : null}
                      {r.state === "uncertain" ? (
                        <p className="text-warning">{t("auto.uncertainHint")}</p>
                      ) : null}
                      {r.output && typeof r.output.summary === "string" ? (
                        <p className="text-muted-foreground">{String(r.output.summary).slice(0, 160)}</p>
                      ) : null}
                      {r.output && Array.isArray(r.output.createdTaskIds) ? (
                        <p className="text-muted-foreground">
                          {t("auto.tasksCreated", { count: (r.output.createdTaskIds as unknown[]).length })}
                        </p>
                      ) : null}
                    </td>
                    <td className="px-3 py-2">
                      <code className="text-xs">{r.correlationId}</code>
                    </td>
                    <td className="px-3 py-2">
                      {r.state === "queued" || r.state === "dispatching" ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            call(
                              `/api/w/${workspaceId}/automations/runs/${r.id}/cancel`,
                              {},
                              t("auto.cancelRequested"),
                            )
                          }
                        >
                          {t("action.cancel")}
                        </Button>
                      ) : null}
                      {r.state === "uncertain" && !r.acknowledgedAt && data.canRun ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={!reauthed}
                          onClick={() =>
                            call(
                              `/api/w/${workspaceId}/automations/runs/${r.id}/acknowledge`,
                              {},
                              t("auto.acknowledged"),
                            )
                          }
                        >
                          {t("action.acknowledge")}
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
                {!data?.runs.length ? (
                  <tr>
                    <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                      {t("auto.noRuns")}
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
          <p className="px-3 py-2 text-xs text-muted-foreground">{t("auto.cancelNote")}</p>
        </CardBody>
      </Card>

      {editConn ? (
        <ConnectionDialog
          workspaceId={workspaceId}
          initial={editConn === "new" ? null : editConn}
          onClose={() => setEditConn(null)}
          onSaved={async () => {
            setEditConn(null);
            await load();
          }}
          onError={handle}
        />
      ) : null}
      {editBinding && data ? (
        <BindingDialog
          workspaceId={workspaceId}
          connections={data.connections}
          initial={editBinding === "new" ? null : editBinding}
          onClose={() => setEditBinding(null)}
          onSaved={async () => {
            setEditBinding(null);
            await load();
          }}
          onError={handle}
        />
      ) : null}
      {runFor ? (
        <RunDialog
          workspaceId={workspaceId}
          run={runFor}
          onClose={() => setRunFor(null)}
          onDone={async (correlationId) => {
            setRunFor(null);
            const msg = t("auto.runQueued", { id: correlationId });
            setMessage(msg);
            announce(msg);
            await load();
          }}
          onError={handle}
        />
      ) : null}
    </div>
  );
}

function ConnectionDialog({
  workspaceId,
  initial,
  onClose,
  onSaved,
  onError,
}: {
  workspaceId: string;
  initial: Connection | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onError: (e: ApiError) => void;
}) {
  const { t } = useI18n();
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={initial ? t("auto.editConnection") : t("auto.addConnection")}
      closeLabel={t("action.close")}
      wide
    >
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const secret = String(f.get("secret") ?? "");
          const r = await api(`/api/w/${workspaceId}/automations/connections`, {
            body: {
              ...(initial ? { id: initial.id, version: initial.version } : {}),
              name: String(f.get("name") ?? ""),
              baseUrl: String(f.get("baseUrl") ?? ""),
              webhookPrefix: String(f.get("prefix") || "webhook"),
              healthPath: String(f.get("health") || "healthz"),
              authHeaderName: String(f.get("header") ?? ""),
              enabled: f.get("enabled") === "on",
              ...(secret ? { authSecret: secret } : {}),
            },
          });
          if (!r.ok) return onError(r.error);
          await onSaved();
        }}
      >
        <Field id="ac-name" label={t("auto.f.name")}>
          <Input name="name" defaultValue={initial?.name} required maxLength={80} />
        </Field>
        <Field id="ac-url" label={t("auto.f.baseUrl")} hint={t("auto.f.baseUrlHint")}>
          <Input
            name="baseUrl"
            defaultValue={initial?.baseUrl}
            required
            placeholder="https://n8n.example.com"
          />
        </Field>
        <Field id="ac-prefix" label={t("auto.f.prefix")} hint={t("auto.f.prefixHint")}>
          <Input name="prefix" defaultValue={initial?.webhookPrefix ?? "webhook"} />
        </Field>
        <Field id="ac-health" label={t("auto.f.health")}>
          <Input name="health" defaultValue={initial?.healthPath ?? "healthz"} />
        </Field>
        <Field id="ac-header" label={t("auto.f.header")} hint={t("auto.f.headerHint")}>
          <Input name="header" defaultValue={initial?.authHeaderName ?? "X-TenantOps-Token"} required />
        </Field>
        <Field
          id="ac-secret"
          label={t("auto.f.secret")}
          hint={
            initial?.secretStored
              ? t("auto.secretStored", { hint: initial.secretHint ?? "" })
              : t("auto.f.secretHint")
          }
        >
          <Input name="secret" type="password" autoComplete="new-password" minLength={16} maxLength={512} />
        </Field>
        <Checkbox
          name="enabled"
          id="ac-enabled"
          defaultChecked={initial?.enabled ?? true}
          label={t("auto.f.enabled")}
        />
        <div className="sm:col-span-2">
          <Button type="submit">{t("action.save")}</Button>
        </div>
      </form>
    </Dialog>
  );
}

function BindingDialog({
  workspaceId,
  connections,
  initial,
  onClose,
  onSaved,
  onError,
}: {
  workspaceId: string;
  connections: Connection[];
  initial: Binding | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onError: (e: ApiError) => void;
}) {
  const { t } = useI18n();
  const [jsonError, setJsonError] = React.useState(false);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={initial ? t("auto.editWorkflow") : t("auto.addWorkflow")}
      closeLabel={t("action.close")}
      wide
    >
      <form
        className="grid gap-3 sm:grid-cols-2"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          let fields: unknown = [];
          try {
            fields = JSON.parse(String(f.get("fields") || "[]"));
            setJsonError(false);
          } catch {
            setJsonError(true);
            return;
          }
          const scheduleOn = f.get("schedule") === "on";
          const mode = f.get("mode") === "daily" ? "daily" : "interval";
          const r = await api(`/api/w/${workspaceId}/automations/bindings`, {
            body: {
              ...(initial ? { id: initial.id, version: initial.version } : {}),
              connectionId: String(f.get("connection")),
              name: String(f.get("name") ?? ""),
              description: String(f.get("description") ?? "") || null,
              kind: String(f.get("kind")),
              webhookPath: String(f.get("path") ?? ""),
              contextSource: String(f.get("context")),
              idempotent: f.get("idempotent") === "on",
              timeoutSeconds: Number(f.get("timeout")),
              inputFields: fields,
              schedule: scheduleOn
                ? mode === "interval"
                  ? { enabled: true, mode, intervalHours: Number(f.get("hours")) }
                  : { enabled: true, mode, time: String(f.get("time")) }
                : null,
            },
          });
          if (!r.ok) return onError(r.error);
          await onSaved();
        }}
      >
        <Field id="ab-conn" label={t("auto.f.connection")}>
          <Select name="connection" defaultValue={initial?.connectionId ?? connections[0]?.id}>
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="ab-name" label={t("auto.f.name")}>
          <Input name="name" defaultValue={initial?.name} required maxLength={80} />
        </Field>
        <Field id="ab-desc" label={t("auto.f.description")}>
          <Input name="description" defaultValue={initial?.description ?? ""} maxLength={500} />
        </Field>
        <Field id="ab-kind" label={t("auto.f.kind")}>
          <Select name="kind" defaultValue={initial?.kind ?? "report"}>
            <option value="report">{t("auto.kind.report")}</option>
            <option value="findings_summary">{t("auto.kind.findings_summary")}</option>
            <option value="tasks">{t("auto.kind.tasks")}</option>
          </Select>
        </Field>
        <Field id="ab-path" label={t("auto.f.path")} hint={t("auto.f.pathHint")}>
          <Input
            name="path"
            defaultValue={initial?.webhookPath}
            required
            placeholder="tenantops-findings-summary"
          />
        </Field>
        <Field id="ab-context" label={t("auto.f.context")} hint={t("auto.f.contextHint")}>
          <Select name="context" defaultValue={initial?.contextSource ?? "none"}>
            <option value="none">{t("auto.context.none")}</option>
            <option value="findings">{t("auto.context.findings")}</option>
            <option value="licenses">{t("auto.context.licenses")}</option>
          </Select>
        </Field>
        <Field id="ab-timeout" label={t("auto.f.timeout")}>
          <Input
            name="timeout"
            type="number"
            min={5}
            max={300}
            defaultValue={initial?.timeoutSeconds ?? 60}
          />
        </Field>
        <Checkbox
          name="idempotent"
          id="ab-idem"
          defaultChecked={initial?.idempotent ?? false}
          label={t("auto.f.idempotent")}
        />
        <div className="sm:col-span-2">
          <Field
            id="ab-fields"
            label={t("auto.f.fields")}
            hint={t("auto.f.fieldsHint")}
            error={jsonError ? t("auto.f.fieldsInvalid") : undefined}
          >
            <Textarea
              name="fields"
              rows={4}
              className="font-mono text-xs"
              defaultValue={JSON.stringify(initial?.inputFields ?? [], null, 2)}
            />
          </Field>
        </div>
        <fieldset className="grid gap-2 rounded-md border border-border p-2 sm:col-span-2 sm:grid-cols-3">
          <legend className="px-1 text-xs font-medium text-muted-foreground">{t("auto.f.schedule")}</legend>
          <Checkbox
            name="schedule"
            id="ab-sched"
            defaultChecked={initial?.schedule?.enabled ?? false}
            label={t("auto.f.scheduleOn")}
          />
          <Field id="ab-mode" label={t("auto.f.mode")}>
            <Select name="mode" defaultValue={initial?.schedule?.mode ?? "interval"}>
              <option value="interval">{t("auto.mode.interval")}</option>
              <option value="daily">{t("auto.mode.daily")}</option>
            </Select>
          </Field>
          <Field id="ab-hours" label={t("auto.f.hours")}>
            <Input
              name="hours"
              type="number"
              min={1}
              max={168}
              defaultValue={initial?.schedule?.intervalHours ?? 24}
            />
          </Field>
          <Field id="ab-time" label={t("auto.f.time")}>
            <Input name="time" type="time" defaultValue={initial?.schedule?.time ?? "07:00"} />
          </Field>
          <p className="text-xs text-muted-foreground sm:col-span-3">{t("auto.f.scheduleNote")}</p>
        </fieldset>
        <div className="sm:col-span-2">
          <Button type="submit">{t("action.save")}</Button>
        </div>
      </form>
    </Dialog>
  );
}

function RunDialog({
  workspaceId,
  run,
  onClose,
  onDone,
  onError,
}: {
  workspaceId: string;
  run: { binding: Binding; test: boolean; key: string };
  onClose: () => void;
  onDone: (correlationId: string) => Promise<void>;
  onError: (e: ApiError) => void;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = React.useState(false);
  const b = run.binding;
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={run.test ? t("auto.testRunTitle", { name: b.name }) : t("auto.runTitle", { name: b.name })}
      description={run.test ? t("auto.testRunNote") : t("auto.runNote")}
      closeLabel={t("action.close")}
    >
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const input: Record<string, unknown> = {};
          for (const field of b.inputFields) {
            if (field.type === "boolean") input[field.name] = f.get(field.name) === "on";
            else if (f.get(field.name))
              input[field.name] =
                field.type === "number" ? Number(f.get(field.name)) : String(f.get(field.name));
          }
          setBusy(true);
          // The request key is fixed for this dialog, so a double submit cannot start two runs.
          const r = await api<{ correlationId: string }>(
            `/api/w/${workspaceId}/automations/bindings/${b.id}/run`,
            {
              body: { input, test: run.test, requestKey: run.key },
            },
          );
          setBusy(false);
          if (!r.ok) return onError(r.error);
          await onDone(r.data.correlationId);
        }}
      >
        {b.inputFields.map((field) =>
          field.type === "boolean" ? (
            <Checkbox key={field.name} name={field.name} id={`run-${field.name}`} label={field.label} />
          ) : (
            <Field
              key={field.name}
              id={`run-${field.name}`}
              label={`${field.label}${field.required ? " *" : ""}`}
            >
              {field.type === "enum" ? (
                <Select name={field.name} required={field.required} defaultValue="">
                  <option value="">-</option>
                  {field.options?.map((o) => (
                    <option key={o} value={o}>
                      {o}
                    </option>
                  ))}
                </Select>
              ) : (
                <Input
                  name={field.name}
                  type={field.type === "number" ? "number" : "text"}
                  required={field.required}
                  maxLength={field.maxLength}
                  min={field.min}
                  max={field.max}
                />
              )}
            </Field>
          ),
        )}
        {b.contextSource !== "none" ? <Alert tone="info">{t("auto.contextNote")}</Alert> : null}
        <Button type="submit" disabled={busy}>
          {run.test ? t("auto.testRun") : t("auto.run")}
        </Button>
      </form>
    </Dialog>
  );
}
