"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, Checkbox } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { CapabilityBadge } from "@/components/status";
import { ActionButton } from "@/components/action-button";
import { ReauthPanel } from "@/components/ops/reauth";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { useFormat } from "@/components/format";
import { api, type ApiError } from "@/lib/api-client";

type Conn = {
  displayName: string;
  tenantId: string | null;
  sharepointHost: string | null;
  exchangeOrganization?: string | null;
  readClientId: string | null;
  readCertConfigured: boolean;
  writeClientId: string | null;
  adminStorageClientId?: string | null;
  adminStorageCertConfigured?: boolean;
  writeCertConfigured: boolean;
  versionReportLocation: string | null;
  writesEnabled: boolean;
  version: number;
};
type Cap = {
  capability: string;
  state: string;
  evidence: Record<string, unknown>;
  checkedAt: string | null;
  support?: "implemented" | "experimental" | "gated";
  gate?: string;
  missing?: string[];
  lastRun?: { status: string; at: string; scope: "tenant" | "selected_sites"; items: number } | null;
  effective?: string;
};

/** Product support, this connection's configuration and the latest collection, kept apart. */
function SupportCell({ c }: { c: Cap | undefined }) {
  const { t, tx } = useI18n();
  if (!c?.support) return null;
  return (
    <span className="text-xs">
      {t(`conn.support.${c.support}`)}
      {c.gate ? <span className="block text-muted-foreground">{tx(`err.${c.gate}`)}</span> : null}
    </span>
  );
}
function ConnectionCell({ c }: { c: Cap | undefined }) {
  const { t, tx } = useI18n();
  const fmt = useFormat();
  if (!c) return null;
  const shown = c.effective ?? c.state;
  return (
    <span className="flex flex-col gap-1 text-xs">
      <CapabilityBadge state={shown} />
      {shown !== c.state ? (
        <span className="text-muted-foreground">{t("conn.probeWas", { state: tx(`cap.${c.state}`) })}</span>
      ) : null}
      {c.missing?.length ? (
        <span className="text-muted-foreground">{t("conn.missing", { fields: c.missing.join(", ") })}</span>
      ) : null}
      {c.lastRun ? (
        <span className="text-muted-foreground">
          {t(c.lastRun.scope === "selected_sites" ? "conn.lastRunScoped" : "conn.lastRun", {
            status: tx(`conn.run.${c.lastRun.status}`),
            time: fmt.rel(c.lastRun.at),
            items: fmt.num(c.lastRun.items),
          })}
        </span>
      ) : null}
    </span>
  );
}
type Src = {
  key: string;
  module: string;
  api: string;
  stability: string;
  permissions: string[];
  entitlement: string;
  scope: string;
  resourceRole?: string;
};
type Act = {
  key: string;
  module: string;
  api: string;
  permissions: string[];
  entitlement: string;
  notes: string;
};

export function ConnectionView({
  workspaceId,
  mode,
  canManage,
  canScan,
  recentReauth,
  identityKind,
  entraStepUpAvailable,
}: {
  workspaceId: string;
  mode: "demo" | "live";
  canManage: boolean;
  canScan: boolean;
  recentReauth: boolean;
  identityKind: "local" | "entra";
  entraStepUpAvailable: boolean;
}) {
  const { t, tx, announce } = useI18n();
  const errText = useErrorText();
  const fmt = useFormat();
  const [conn, setConn] = React.useState<Conn | null>(null);
  const [certs, setCerts] = React.useState<{
    read: { notAfter: string } | null;
    write: { notAfter: string } | null;
  } | null>(null);
  const [matrix, setMatrix] = React.useState<{ matrix: Cap[]; sources: Src[]; actions: Act[] } | null>(null);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [reauthed, setReauthed] = React.useState(recentReauth);
  const [writes, setWrites] = React.useState(false);
  const load = React.useCallback(async () => {
    const [c, m] = await Promise.all([
      api<{ connection: Conn; certificates: typeof certs }>(`/api/w/${workspaceId}/connection`),
      api<{ matrix: Cap[]; sources: Src[]; actions: Act[] }>(`/api/w/${workspaceId}/capabilities`),
    ]);
    if (c.ok) {
      setConn(c.data.connection);
      setCerts(c.data.certificates);
      setWrites(c.data.connection.writesEnabled);
    } else setError(c.error);
    if (m.ok) setMatrix(m.data);
  }, [workspaceId]);
  useLoad(load);
  const caps = new Map((matrix?.matrix ?? []).map((c) => [c.capability, c]));
  const editable = canManage && mode === "live";
  return (
    <div className="space-y-6">
      {mode === "demo" ? <Alert tone="info">{t("conn.demoFixed")}</Alert> : null}
      {error ? (
        <Alert tone="danger" live>
          {errText(error)}
        </Alert>
      ) : null}
      {editable && !reauthed ? (
        <Card>
          <CardBody>
            <ReauthPanel
              kind={identityKind}
              entraStepUpAvailable={entraStepUpAvailable}
              returnTo={`/w/${workspaceId}/connection`}
              onDone={() => setReauthed(true)}
            />
          </CardBody>
        </Card>
      ) : null}
      {conn ? (
        <form
          className="space-y-4"
          onSubmit={async (e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const v = (k: string) => (f.get(k) === null ? undefined : String(f.get(k)).trim() || null);
            const r = await api<Conn>(`/api/w/${workspaceId}/connection`, {
              method: "PUT",
              body: {
                displayName: v("displayName") ?? conn.displayName,
                tenantId: v("tenantId"),
                sharepointHost: v("sharepointHost"),
                exchangeOrganization: v("exchangeOrganization"),
                readClientId: v("readClientId"),
                readCertRef: v("readCertRef") ?? undefined,
                writeClientId: v("writeClientId"),
                writeCertRef: v("writeCertRef") ?? undefined,
                adminStorageClientId: v("adminStorageClientId"),
                adminStorageCertRef: v("adminStorageCertRef") ?? undefined,
                versionReportLocation: v("versionReportLocation"),
                writesEnabled: writes,
                version: conn.version,
              },
            });
            if (!r.ok) {
              if (r.error.code === "reauth_required") setReauthed(false);
              return setError(r.error);
            }
            setError(null);
            announce(t("action.saved"));
            void load();
          }}
        >
          <fieldset disabled={!editable || !reauthed} className="grid gap-4 lg:grid-cols-3">
            <Card>
              <CardHeader>
                <CardTitle as="h2">1. {t("conn.step.tenant")}</CardTitle>
              </CardHeader>
              <CardBody className="space-y-3">
                <Field id="c-name" label={t("conn.displayName")}>
                  <Input name="displayName" defaultValue={conn.displayName} maxLength={120} />
                </Field>
                <Field id="c-tenant" label={t("conn.tenantId")}>
                  <Input
                    name="tenantId"
                    defaultValue={conn.tenantId ?? ""}
                    placeholder="00000000-0000-0000-0000-000000000000"
                  />
                </Field>
                <Field id="c-sp" label={t("conn.spHost")}>
                  <Input
                    name="sharepointHost"
                    defaultValue={conn.sharepointHost ?? ""}
                    placeholder="contoso.sharepoint.com"
                  />
                </Field>
                <Field id="c-exo" label={t("conn.exoOrg")}>
                  <Input
                    name="exchangeOrganization"
                    defaultValue={conn.exchangeOrganization ?? ""}
                    placeholder="contoso.onmicrosoft.com"
                  />
                </Field>
              </CardBody>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle as="h2">2. {t("conn.step.read")}</CardTitle>
              </CardHeader>
              <CardBody className="space-y-3">
                <Field id="c-rid" label={t("conn.readClientId")}>
                  <Input name="readClientId" defaultValue={conn.readClientId ?? ""} />
                </Field>
                <Field
                  id="c-rcert"
                  label={t("conn.readCert")}
                  hint={`${t("conn.certHint")}${certs?.read ? ` | ${fmt.dt(certs.read.notAfter)}` : ""}`}
                >
                  <Input
                    name="readCertRef"
                    placeholder={conn.readCertConfigured ? "(configured)" : "tenantops-read.pfx"}
                  />
                </Field>
                <Field id="c-rep" label={t("conn.reportLocation")} hint={t("sp.versionReportNote")}>
                  <Input
                    name="versionReportLocation"
                    defaultValue={conn.versionReportLocation ?? ""}
                    placeholder="https://contoso.sharepoint.com/sites/IT/Reports"
                  />
                </Field>
              </CardBody>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle as="h2">3. {t("conn.step.write")}</CardTitle>
              </CardHeader>
              <CardBody className="space-y-3">
                <Field id="c-wid" label={t("conn.writeClientId")}>
                  <Input name="writeClientId" defaultValue={conn.writeClientId ?? ""} />
                </Field>
                <Field
                  id="c-wcert"
                  label={t("conn.writeCert")}
                  hint={certs?.write ? fmt.dt(certs.write.notAfter) : undefined}
                >
                  <Input
                    name="writeCertRef"
                    placeholder={conn.writeCertConfigured ? "(configured)" : "tenantops-write.pfx"}
                  />
                </Field>
                <Checkbox
                  label={t("conn.writesEnabled")}
                  checked={writes}
                  onChange={(e) => setWrites(e.target.checked)}
                />
                <p className="text-xs text-muted-foreground">{t("conn.writesNote")}</p>
              </CardBody>
            </Card>
            <Card className="lg:col-span-3">
              <CardHeader>
                <CardTitle as="h2">{t("conn.adminStorage")}</CardTitle>
              </CardHeader>
              <CardBody className="grid gap-3 md:grid-cols-2">
                <p className="text-xs text-muted-foreground md:col-span-2">{t("conn.adminStorageNote")}</p>
                <Field id="c-asid" label={t("conn.adminStorageClientId")}>
                  <Input name="adminStorageClientId" defaultValue={conn.adminStorageClientId ?? ""} />
                </Field>
                <Field id="c-ascert" label={t("conn.adminStorageCert")}>
                  <Input
                    name="adminStorageCertRef"
                    placeholder={
                      conn.adminStorageCertConfigured ? "(configured)" : "tenantops-admin-storage.pfx"
                    }
                  />
                </Field>
              </CardBody>
            </Card>
          </fieldset>
          {editable ? (
            <Button type="submit" disabled={!reauthed}>
              {t("action.save")}
            </Button>
          ) : null}
        </form>
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle as="h2">4. {t("conn.matrix")}</CardTitle>
          {canScan ? (
            <ActionButton
              path={`/api/w/${workspaceId}/probe`}
              label="conn.probe"
              success="conn.probeQueued"
              workspaceId={workspaceId}
            />
          ) : null}
        </CardHeader>
        <CardBody>
          <div className="relative overflow-x-auto" role="region" aria-label={t("conn.matrix")} tabIndex={0}>
            <table className="w-full min-w-[1040px] text-sm">
              <caption className="sr-only">{t("conn.matrix")}</caption>
              <thead className="bg-surface-muted text-left">
                <tr>
                  <th scope="col" className="px-2 py-2">
                    {t("findings.module")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("col.source")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("conn.supportCol")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("conn.connectionCol")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("conn.permissions")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("conn.entitlement")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("conn.checked")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {(matrix?.sources ?? []).map((s) => {
                  const c = caps.get(s.key);
                  return (
                    <tr key={s.key} className="border-t border-border align-top">
                      <td className="px-2 py-2">{tx(`mod.${s.module}`)}</td>
                      <td className="px-2 py-2">
                        <span className="font-medium">{tx(`src.${s.key}`)}</span>
                        <code className="block break-all text-[11px] text-muted-foreground">{s.api}</code>
                      </td>
                      <td className="px-2 py-2">
                        <SupportCell c={c} />
                      </td>
                      <td className="px-2 py-2">
                        <ConnectionCell c={c} />
                      </td>
                      <td className="px-2 py-2 text-xs">
                        {s.permissions.join(", ")}
                        {s.resourceRole ? (
                          <span className="block text-muted-foreground">{s.resourceRole}</span>
                        ) : null}
                      </td>
                      <td className="px-2 py-2 text-xs">{s.entitlement}</td>
                      <td className="px-2 py-2 text-xs">{c?.checkedAt ? fmt.dt(c.checkedAt) : "-"}</td>
                    </tr>
                  );
                })}
                {(matrix?.actions ?? []).map((a) => {
                  const c = caps.get(`write:${a.key}`);
                  return (
                    <tr key={a.key} className="border-t border-border align-top">
                      <td className="px-2 py-2">{tx(`mod.${a.module}`)}</td>
                      <td className="px-2 py-2">
                        <span className="font-medium">
                          {tx(
                            `opk.${a.key === "sharepoint.recycle_purge" ? "sp.recycle_purge" : a.key === "sharepoint.version_trim" ? "sp.version_trim" : a.key === "identity.revoke_sessions" ? "identity.revoke_sessions" : a.key}`,
                          )}
                        </span>
                        <code className="block break-all text-[11px] text-muted-foreground">{a.api}</code>
                      </td>
                      <td className="px-2 py-2">
                        <SupportCell c={c} />
                      </td>
                      <td className="px-2 py-2">
                        <ConnectionCell c={c} />
                      </td>
                      <td className="px-2 py-2 text-xs">{a.permissions.join(", ")}</td>
                      <td className="px-2 py-2 text-xs">{a.notes}</td>
                      <td className="px-2 py-2 text-xs">{c?.checkedAt ? fmt.dt(c.checkedAt) : "-"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </CardBody>
      </Card>
    </div>
  );
}
