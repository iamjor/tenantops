"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import { Copy, KeyRound, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, Checkbox } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { useFormat } from "@/components/format";
import { api, type ApiError } from "@/lib/api-client";
import { ReauthPanel } from "@/components/ops/reauth";

type Provider = {
  provider: string;
  enabled: boolean;
  model: string | null;
  baseUrl?: string | null;
  hasApiKey: boolean;
  apiKeyHint?: string | null;
  maxOutputTokens: number;
  maxToolSteps: number;
  maxTurnTokens?: number;
  maxTurnCost?: number | null;
  timeoutMs: number;
  costRates: Record<string, unknown> | null;
  version: number;
};
type ProvidersResponse = {
  providers: Provider[];
  available: string[];
  authSupport: Record<string, { apiKey: boolean; signIn: string; note: string }>;
  policy: { mode: string; includeCategories?: string[]; approvedAt?: string };
  canManage: boolean;
};
type McpClient = {
  id: string;
  name: string;
  tokenPrefix: string;
  tools: string[];
  expiresAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
};

export function Integrations({
  workspaceId,
  canAi,
  canMcp,
  recentReauth,
  identityKind,
  entraStepUpAvailable,
}: {
  workspaceId: string;
  canAi: boolean;
  canMcp: boolean;
  recentReauth: boolean;
  identityKind: "local" | "entra";
  entraStepUpAvailable: boolean;
}) {
  const { t } = useI18n();
  const [reauthed, setReauthed] = React.useState(recentReauth);
  return (
    <div className="space-y-6">
      {!reauthed ? (
        <Card>
          <CardBody>
            <ReauthPanel
              kind={identityKind}
              entraStepUpAvailable={entraStepUpAvailable}
              returnTo={`/w/${workspaceId}/integrations`}
              onDone={() => setReauthed(true)}
            />
          </CardBody>
        </Card>
      ) : null}
      {canAi ? <AiProviders workspaceId={workspaceId} onReauthRequired={() => setReauthed(false)} /> : null}
      {canMcp ? <McpClients workspaceId={workspaceId} onReauthRequired={() => setReauthed(false)} /> : null}
      {!canAi && !canMcp ? <Alert tone="info">{t("state.forbidden")}</Alert> : null}
    </div>
  );
}

function AiProviders({
  workspaceId,
  onReauthRequired,
}: {
  workspaceId: string;
  onReauthRequired: () => void;
}) {
  const { t, tx, announce } = useI18n();
  const errText = useErrorText();
  const fmt = useFormat();
  const [data, setData] = React.useState<ProvidersResponse | null>(null);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [status, setStatus] = React.useState<Record<string, string>>({});
  const load = React.useCallback(async () => {
    const r = await api<ProvidersResponse>(`/api/w/${workspaceId}/ai/providers`);
    if (r.ok) setData(r.data);
    else setError(r.error);
  }, [workspaceId]);
  useLoad(load);
  const handle = (e: ApiError) => {
    if (e.code === "reauth_required") onReauthRequired();
    setError(e);
  };
  if (!data) return error ? <Alert tone="danger">{errText(error)}</Alert> : null;
  return (
    <section className="space-y-4" aria-labelledby="ai-heading">
      <div>
        <h2 id="ai-heading" className="text-lg font-semibold">
          {t("int.providers")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("int.providersIntro")}</p>
      </div>
      {error ? (
        <Alert tone="danger" live>
          {errText(error)}
        </Alert>
      ) : null}
      <div className="grid gap-4 xl:grid-cols-2">
        {data.available.map((p) => {
          const cur = data.providers.find((x) => x.provider === p);
          const auth = data.authSupport[p]!;
          return (
            <Card key={p}>
              <CardHeader>
                <CardTitle as="h3" className="capitalize">
                  {p}
                </CardTitle>
                {cur?.enabled ? (
                  <Badge tone="success">{t("int.enabled")}</Badge>
                ) : (
                  <Badge>{t("state.unavailable")}</Badge>
                )}
              </CardHeader>
              <CardBody>
                <form
                  className="grid gap-3 sm:grid-cols-2"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const f = new FormData(e.currentTarget);
                    const key = String(f.get("apiKey") ?? "");
                    const rateIn = f.get("rateIn");
                    const body = {
                      provider: p,
                      enabled: f.get("enabled") === "on",
                      model: String(f.get("model") ?? ""),
                      baseUrl: String(f.get("baseUrl") ?? "") || null,
                      maxOutputTokens: Number(f.get("maxTokens")),
                      maxToolSteps: Number(f.get("maxSteps")),
                      timeoutMs: Number(f.get("timeout")),
                      maxTurnTokens: Number(f.get("turnTokens")),
                      maxTurnCost: f.get("turnCost") ? Number(f.get("turnCost")) : null,
                      ...(key ? { apiKey: key } : f.get("clearKey") === "on" ? { apiKey: null } : {}),
                      costRates: rateIn
                        ? {
                            inputPerMTok: Number(rateIn),
                            outputPerMTok: Number(f.get("rateOut")),
                            currency: String(f.get("currency") || "USD"),
                            sourceDate: String(f.get("rateDate")),
                            source: String(f.get("rateSource") || ""),
                          }
                        : null,
                      ...(cur ? { version: cur.version } : {}),
                    };
                    const r = await api(`/api/w/${workspaceId}/ai/providers`, { method: "PUT", body });
                    if (!r.ok) return handle(r.error);
                    setError(null);
                    announce(t("action.saved"));
                    void load();
                  }}
                >
                  <Checkbox
                    name="enabled"
                    label={t("int.enabled")}
                    defaultChecked={cur?.enabled}
                    className="sm:col-span-2"
                  />
                  <Field id={`${p}-model`} label={t("int.model")}>
                    <Input
                      name="model"
                      required
                      defaultValue={cur?.model ?? (p === "test" ? "tenantops-test-1" : "")}
                      maxLength={120}
                    />
                  </Field>
                  <Field id={`${p}-base`} label={p === "ollama" ? t("int.baseUrlOllama") : t("int.baseUrl")}>
                    <Input
                      name="baseUrl"
                      defaultValue={cur?.baseUrl ?? ""}
                      maxLength={300}
                      placeholder={p === "ollama" ? "http://ollama:11434" : ""}
                      required={p === "ollama"}
                    />
                  </Field>
                  {auth.apiKey ? (
                    <Field
                      id={`${p}-key`}
                      label={t("int.apiKey")}
                      hint={
                        cur?.hasApiKey
                          ? t("int.apiKeyStored", { hint: cur.apiKeyHint ?? "" })
                          : t("int.apiKeyNone")
                      }
                      className="sm:col-span-2"
                    >
                      <Input name="apiKey" type="password" autoComplete="off" maxLength={400} />
                    </Field>
                  ) : null}
                  {auth.apiKey && cur?.hasApiKey ? (
                    <Checkbox name="clearKey" label={t("int.clearKey")} className="sm:col-span-2" />
                  ) : null}
                  <Field id={`${p}-tok`} label={t("int.maxTokens")}>
                    <Input
                      name="maxTokens"
                      type="number"
                      min={64}
                      max={16000}
                      defaultValue={cur?.maxOutputTokens ?? 1024}
                    />
                  </Field>
                  <Field id={`${p}-steps`} label={t("int.maxSteps")}>
                    <Input
                      name="maxSteps"
                      type="number"
                      min={0}
                      max={8}
                      defaultValue={cur?.maxToolSteps ?? 4}
                    />
                  </Field>
                  <Field id={`${p}-to`} label={t("int.timeout")}>
                    <Input
                      name="timeout"
                      type="number"
                      min={5000}
                      max={300000}
                      defaultValue={cur?.timeoutMs ?? 60000}
                    />
                  </Field>
                  <Field id={`${p}-tt`} label={t("int.maxTurnTokens")} hint={t("int.maxTurnTokensHint")}>
                    <Input
                      name="turnTokens"
                      type="number"
                      min={1000}
                      max={1000000}
                      defaultValue={cur?.maxTurnTokens ?? 60000}
                    />
                  </Field>
                  <Field id={`${p}-tc`} label={t("int.maxTurnCost")} hint={t("int.maxTurnCostHint")}>
                    <Input
                      name="turnCost"
                      type="number"
                      min={0}
                      max={1000}
                      step="0.01"
                      defaultValue={cur?.maxTurnCost ?? ""}
                    />
                  </Field>
                  <fieldset className="grid gap-2 rounded-md border border-border p-2 sm:col-span-2 sm:grid-cols-3">
                    <legend className="px-1 text-xs font-medium text-muted-foreground">
                      {t("int.rates")}
                    </legend>
                    <Field id={`${p}-ri`} label={t("int.rateIn")}>
                      <Input
                        name="rateIn"
                        type="number"
                        step="0.01"
                        min={0}
                        defaultValue={String(cur?.costRates?.inputPerMTok ?? "")}
                      />
                    </Field>
                    <Field id={`${p}-ro`} label={t("int.rateOut")}>
                      <Input
                        name="rateOut"
                        type="number"
                        step="0.01"
                        min={0}
                        defaultValue={String(cur?.costRates?.outputPerMTok ?? "")}
                      />
                    </Field>
                    <Field id={`${p}-rc`} label={t("int.rateCurrency")}>
                      <Input
                        name="currency"
                        maxLength={5}
                        defaultValue={String(cur?.costRates?.currency ?? "USD")}
                      />
                    </Field>
                    <Field id={`${p}-rd`} label={t("int.rateDate")}>
                      <Input
                        name="rateDate"
                        type="date"
                        defaultValue={String(cur?.costRates?.sourceDate ?? "")}
                      />
                    </Field>
                    <Field id={`${p}-rs`} label={t("int.rateSource")} className="sm:col-span-2">
                      <Input
                        name="rateSource"
                        maxLength={200}
                        defaultValue={String(cur?.costRates?.source ?? "")}
                      />
                    </Field>
                  </fieldset>
                  <p className="text-xs text-muted-foreground sm:col-span-2">
                    {t("int.authMatrix")}: {auth.note} {t("int.signInUnavailable")}
                  </p>
                  <div className="flex flex-wrap gap-2 sm:col-span-2">
                    <Button type="submit">{t("action.save")}</Button>
                    {cur?.enabled ? (
                      <Button
                        variant="secondary"
                        onClick={async () => {
                          const r = await api<{ ok: boolean; models?: string[]; error?: string }>(
                            `/api/w/${workspaceId}/ai/providers/${p}/test`,
                            { method: "POST" },
                          );
                          if (!r.ok) return handle(r.error);
                          setStatus((s) => ({
                            ...s,
                            [p]: r.data.ok
                              ? t("int.testOk", { count: r.data.models?.length ?? 0 })
                              : t("int.testFail", { error: r.data.error ?? "" }),
                          }));
                        }}
                      >
                        {t("int.test")}
                      </Button>
                    ) : null}
                  </div>
                  {status[p] ? (
                    <p role="status" className="text-sm sm:col-span-2">
                      {status[p]}
                    </p>
                  ) : null}
                </form>
              </CardBody>
            </Card>
          );
        })}
      </div>
      <Card>
        <CardHeader>
          <CardTitle as="h3">{t("int.policy")}</CardTitle>
        </CardHeader>
        <CardBody>
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const mode = String(f.get("mode"));
              const r = await api(`/api/w/${workspaceId}/ai/policy`, {
                method: "PUT",
                body: { mode, includeCategories: mode === "extended" ? f.getAll("cat").map(String) : [] },
              });
              if (!r.ok) return handle(r.error);
              announce(t("action.saved"));
              void load();
            }}
          >
            <fieldset className="space-y-2">
              <legend className="sr-only">{t("int.policy")}</legend>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="mode"
                  value="sanitized"
                  defaultChecked={data.policy.mode !== "extended"}
                />{" "}
                {t("int.policySanitized")}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="mode"
                  value="extended"
                  defaultChecked={data.policy.mode === "extended"}
                />{" "}
                {t("int.policyExtended")}
              </label>
              <div className="ml-6 grid gap-1 sm:grid-cols-2">
                {["names", "upns", "urls", "device_names"].map((c) => (
                  <Checkbox
                    key={c}
                    name="cat"
                    value={c}
                    label={tx(`int.cat.${c}`)}
                    defaultChecked={data.policy.includeCategories?.includes(c)}
                  />
                ))}
              </div>
            </fieldset>
            {data.policy.approvedAt ? (
              <p className="text-xs text-muted-foreground">
                {t("int.policyApproved", { date: fmt.dt(data.policy.approvedAt) })}
              </p>
            ) : null}
            <Button type="submit">{t("action.save")}</Button>
          </form>
        </CardBody>
      </Card>
    </section>
  );
}

function McpClients({
  workspaceId,
  onReauthRequired,
}: {
  workspaceId: string;
  onReauthRequired: () => void;
}) {
  const { t, announce } = useI18n();
  const errText = useErrorText();
  const fmt = useFormat();
  const [data, setData] = React.useState<{
    items: McpClient[];
    tools: string[];
    endpoint: string;
  } | null>(null);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [token, setToken] = React.useState<string | null>(null);
  const load = React.useCallback(async () => {
    const r = await api<{ items: McpClient[]; tools: string[]; endpoint: string }>(
      `/api/w/${workspaceId}/mcp-clients`,
    );
    if (r.ok) setData(r.data);
    else setError(r.error);
  }, [workspaceId]);
  useLoad(load);
  const handle = (e: ApiError) => {
    if (e.code === "reauth_required") onReauthRequired();
    setError(e);
  };
  if (!data) return error ? <Alert tone="danger">{errText(error)}</Alert> : null;
  return (
    <section className="space-y-4" aria-labelledby="mcp-heading">
      <div>
        <h2 id="mcp-heading" className="text-lg font-semibold">
          {t("int.mcp")}
        </h2>
        <p className="text-sm text-muted-foreground">{t("int.mcpIntro")}</p>
        <p className="mt-1 text-sm">
          {t("int.mcpEndpoint")}:{" "}
          <code className="break-all rounded bg-surface-muted px-1">{data.endpoint}</code>
        </p>
        <p className="text-xs text-muted-foreground">{t("int.mcpOauthUnavailable")}</p>
      </div>
      {error ? (
        <Alert tone="danger" live>
          {errText(error)}
        </Alert>
      ) : null}
      {token ? (
        <Alert tone="warning" title={t("int.mcpTokenOnce")}>
          <div className="flex flex-wrap items-center gap-2">
            <code className="break-all rounded bg-surface px-2 py-1 text-xs">{token}</code>
            <Button size="sm" variant="secondary" onClick={() => void navigator.clipboard.writeText(token)}>
              <Copy aria-hidden />
              {t("action.copy")}
            </Button>
          </div>
        </Alert>
      ) : null}
      <Card>
        <CardBody>
          <form
            className="grid gap-3 sm:grid-cols-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const r = await api<{ token: string }>(`/api/w/${workspaceId}/mcp-clients`, {
                body: {
                  name: f.get("name"),
                  tools: f.getAll("tools").map(String),
                  expiresInDays: Number(f.get("days")),
                },
              });
              if (!r.ok) return handle(r.error);
              setToken(r.data.token);
              announce(t("int.mcpTokenOnce"));
              void load();
            }}
          >
            <Field id="mcp-name" label={t("int.mcpName")}>
              <Input name="name" required maxLength={80} />
            </Field>
            <Field id="mcp-days" label={t("int.mcpExpires")}>
              <Input name="days" type="number" min={1} max={365} defaultValue={30} />
            </Field>
            <fieldset className="sm:col-span-2">
              <legend className="mb-1 text-sm font-medium">{t("int.mcpTools")}</legend>
              <div className="grid gap-1 sm:grid-cols-3">
                {data.tools.map((tool) => (
                  <Checkbox
                    key={tool}
                    name="tools"
                    value={tool}
                    label={<code className="text-xs">{tool}</code>}
                    defaultChecked={
                      !["start_scan", "prepare_cleanup_preview", "create_task", "update_task"].includes(tool)
                    }
                  />
                ))}
              </div>
            </fieldset>
            <div>
              <Button type="submit">
                <KeyRound aria-hidden />
                {t("int.mcpCreate")}
              </Button>
            </div>
          </form>
        </CardBody>
      </Card>
      <ul className="divide-y divide-border rounded-lg border border-border bg-surface text-sm">
        {data.items.map((c) => (
          <li key={c.id} className="flex flex-wrap items-center gap-3 px-4 py-2">
            <span className="font-medium">{c.name}</span>
            <code className="text-xs">{c.tokenPrefix}...</code>
            <span className="text-xs text-muted-foreground">{c.tools.join(", ")}</span>
            <span className="text-xs text-muted-foreground">
              {t("int.mcpLastUsed")}: {c.lastUsedAt ? fmt.dt(c.lastUsedAt) : "-"} | {fmt.dt(c.expiresAt)}
            </span>
            {c.revokedAt ? (
              <Badge>{t("int.mcpRevoked")}</Badge>
            ) : (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-danger"
                onClick={async () => {
                  const r = await api(`/api/w/${workspaceId}/mcp-clients/${c.id}`, { method: "DELETE" });
                  if (!r.ok) return handle(r.error);
                  void load();
                }}
              >
                <Trash2 aria-hidden />
                {t("int.mcpRevoke")}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
