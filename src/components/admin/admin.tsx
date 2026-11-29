"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import { Copy, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, Select, Checkbox } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { ReauthPanel } from "@/components/ops/reauth";
import { BrandingAssetsCard } from "@/components/admin/branding-assets";
import { SectionNav } from "@/components/section-nav";
import type { PublishedBranding } from "@/lib/branding";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { useFormat } from "@/components/format";
import { api, type ApiError } from "@/lib/api-client";

type User = {
  id: string;
  email: string;
  displayName: string;
  kind: "local" | "entra";
  role: "admin" | "standard";
  status: "active" | "disabled";
  mfaEnabledAt: string | null;
  mfaRequired: boolean;
  lastLoginAt: string | null;
};
type Ws = { id: string; name: string; mode: string };
type Mapping = { id: string; workspaceId: string; appRoleValue: string; capabilities: string[] };

export function AdminPanel({
  me,
  workspaces,
  capabilities,
  branding,
  brandAssets,
  recentReauth,
  identityKind,
  entraStepUpAvailable,
}: {
  me: string;
  workspaces: Ws[];
  capabilities: string[];
  branding: { orgName: string | null; footerLabel: string | null };
  brandAssets: PublishedBranding;
  recentReauth: boolean;
  identityKind: "local" | "entra";
  entraStepUpAvailable: boolean;
}) {
  const { t, tx, announce } = useI18n();
  const errText = useErrorText();
  const fmt = useFormat();
  const [users, setUsers] = React.useState<User[]>([]);
  const [mappings, setMappings] = React.useState<Mapping[]>([]);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [link, setLink] = React.useState<string | null>(null);
  const [kind, setKind] = React.useState<"local" | "entra">("local");
  const [reauthed, setReauthed] = React.useState(recentReauth);
  const handle = (e: ApiError) => {
    if (e.code === "reauth_required") setReauthed(false);
    setError(e);
  };
  const load = React.useCallback(async () => {
    const [u, m] = await Promise.all([
      api<{ items: User[] }>("/api/admin/users"),
      api<{ items: Mapping[] }>("/api/admin/role-mappings"),
    ]);
    if (u.ok) setUsers(u.data.items);
    if (m.ok) setMappings(m.data.items);
  }, []);
  useLoad(load);
  const patch = async (id: string, body: Record<string, unknown>) => {
    const r = await api(`/api/admin/users/${id}`, { method: "PATCH", body });
    if (!r.ok) return handle(r.error);
    announce(t("action.saved"));
    void load();
  };
  return (
    <div className="space-y-6">
      <SectionNav
        label={t("docs.onThisPage")}
        items={[
          { id: "accounts", label: t("adm.accounts") },
          { id: "invite", label: t("adm.invite") },
          { id: "workspaces", label: t("adm.workspaces") },
          { id: "branding", label: t("adm.branding") },
          { id: "organization-logo", label: t("adm.brandAssets") },
          { id: "role-mappings", label: t("adm.roleMappings") },
        ]}
      />
      {!reauthed ? (
        <Card>
          <CardBody>
            <ReauthPanel
              kind={identityKind}
              entraStepUpAvailable={entraStepUpAvailable}
              returnTo="/admin"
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
      <Card id="accounts" className="scroll-mt-20">
        <CardHeader>
          <CardTitle>{t("adm.accounts")}</CardTitle>
        </CardHeader>
        <CardBody>
          <div className="relative overflow-x-auto" role="region" aria-label={t("adm.accounts")} tabIndex={0}>
            <table className="w-full min-w-[820px] text-sm">
              <caption className="sr-only">{t("adm.accounts")}</caption>
              <thead className="bg-surface-muted text-left">
                <tr>
                  <th scope="col" className="px-2 py-2">
                    {t("col.displayName")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("acct.identity")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("adm.role")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("col.status")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("adm.mfa")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    {t("adm.lastLogin")}
                  </th>
                  <th scope="col" className="px-2 py-2">
                    <span className="sr-only">{t("action.edit")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {users.map((u) => (
                  <tr key={u.id} className="border-t border-border align-top">
                    <td className="px-2 py-2">
                      <span className="font-medium">{u.displayName}</span>
                      <span className="block text-xs text-muted-foreground">{u.email}</span>
                    </td>
                    <td className="px-2 py-2">{tx(`adm.kind.${u.kind}`)}</td>
                    <td className="px-2 py-2">{tx(`adm.role.${u.role}`)}</td>
                    <td className="px-2 py-2">
                      <Badge tone={u.status === "active" ? "success" : "neutral"}>
                        {tx(`adm.status.${u.status}`)}
                      </Badge>
                    </td>
                    <td className="px-2 py-2">
                      {u.kind === "entra" ? (
                        <span className="text-xs text-muted-foreground">Entra</span>
                      ) : u.mfaEnabledAt ? (
                        <Badge tone="success">{t("val.yes")}</Badge>
                      ) : (
                        <Badge tone={u.mfaRequired || u.role === "admin" ? "warning" : "neutral"}>
                          {t("val.no")}
                        </Badge>
                      )}
                    </td>
                    <td className="px-2 py-2 text-xs">{u.lastLoginAt ? fmt.dt(u.lastLoginAt) : "-"}</td>
                    <td className="px-2 py-2">
                      {u.id !== me ? (
                        <div className="flex flex-wrap gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!reauthed}
                            onClick={() =>
                              patch(u.id, { status: u.status === "active" ? "disabled" : "active" })
                            }
                          >
                            {u.status === "active" ? t("adm.disable") : t("adm.enable")}
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={!reauthed}
                            onClick={() => patch(u.id, { role: u.role === "admin" ? "standard" : "admin" })}
                          >
                            {u.role === "admin" ? t("adm.makeStandard") : t("adm.makeAdmin")}
                          </Button>
                          {u.kind === "local" && u.role !== "admin" ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={!reauthed}
                              onClick={() => patch(u.id, { mfaRequired: !u.mfaRequired })}
                            >
                              {t("adm.requireMfa")}: {u.mfaRequired ? t("val.yes") : t("val.no")}
                            </Button>
                          ) : null}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </CardBody>
      </Card>
      <Card id="invite" className="scroll-mt-20">
        <CardHeader>
          <CardTitle>{t("adm.invite")}</CardTitle>
        </CardHeader>
        <CardBody className="space-y-3">
          {link ? (
            <Alert tone="warning" title={t("adm.inviteLink")}>
              <div className="flex flex-wrap items-center gap-2">
                <code className="break-all text-xs">{link}</code>
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => void navigator.clipboard.writeText(link)}
                >
                  <Copy aria-hidden />
                  {t("action.copy")}
                </Button>
              </div>
            </Alert>
          ) : null}
          <form
            className="grid gap-3 sm:grid-cols-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const f = new FormData(form);
              const base = {
                email: f.get("email"),
                displayName: f.get("name"),
                workspaceId: f.get("workspace") || null,
                capabilities: f.getAll("cap").map(String),
              };
              const r = await api<{ link?: string; emailed?: boolean }>("/api/admin/invitations", {
                body:
                  kind === "local"
                    ? { kind, ...base }
                    : { kind, ...base, tenantId: f.get("tenant"), objectId: f.get("oid") },
              });
              if (!r.ok) return handle(r.error);
              setError(null);
              setLink(r.data.link ?? null);
              form.reset();
              announce(r.data.emailed ? t("adm.inviteEmailed") : t("action.saved"));
              void load();
            }}
          >
            <fieldset className="flex flex-wrap gap-4 sm:col-span-2">
              <legend className="sr-only">{t("acct.identity")}</legend>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" checked={kind === "local"} onChange={() => setKind("local")} />{" "}
                {t("adm.inviteLocal")}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="radio" checked={kind === "entra"} onChange={() => setKind("entra")} />{" "}
                {t("adm.inviteEntra")}
              </label>
            </fieldset>
            <Field id="inv-name" label={t("acct.displayName")}>
              <Input name="name" required maxLength={120} />
            </Field>
            <Field id="inv-email" label={t("auth.email")}>
              <Input name="email" type="email" required />
            </Field>
            {kind === "entra" ? (
              <>
                <Field id="inv-tenant" label={t("adm.tenant")}>
                  <Input name="tenant" required />
                </Field>
                <Field id="inv-oid" label={t("adm.tenantObjectId")}>
                  <Input name="oid" required />
                </Field>
              </>
            ) : null}
            <Field id="inv-ws" label={t("adm.workspace")}>
              <Select name="workspace">
                <option value="">-</option>
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </Select>
            </Field>
            <fieldset className="grid gap-1 sm:col-span-2 sm:grid-cols-3">
              <legend className="mb-1 text-sm font-medium">{t("ws.members")}</legend>
              {capabilities.map((c) => (
                <Checkbox
                  key={c}
                  name="cap"
                  value={c}
                  label={tx(`capl.${c}`)}
                  defaultChecked={c === "tenant.read" || c === "tasks.manage"}
                />
              ))}
            </fieldset>
            <div>
              <Button type="submit" disabled={!reauthed}>
                {t("adm.invite")}
              </Button>
            </div>
          </form>
        </CardBody>
      </Card>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card id="workspaces" className="scroll-mt-20">
          <CardHeader>
            <CardTitle>{t("adm.workspaces")}</CardTitle>
          </CardHeader>
          <CardBody className="space-y-3">
            <ul className="space-y-1 text-sm">
              {workspaces.map((w) => (
                <li key={w.id} className="flex items-center gap-2">
                  <span className="font-medium">{w.name}</span>
                  <Badge tone={w.mode === "demo" ? "demo" : "info"}>{tx(`misc.${w.mode}`)}</Badge>
                </li>
              ))}
            </ul>
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={async (e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                const r = await api<{ id: string }>("/api/admin/workspaces", {
                  body: { name: f.get("name"), mode: f.get("mode") },
                });
                if (!r.ok) return handle(r.error);
                window.location.assign(new URL(`/w/${r.data.id}`, window.location.origin).href);
              }}
            >
              <Field id="ws-name" label={t("adm.newWorkspace")}>
                <Input name="name" required maxLength={80} />
              </Field>
              <Field id="ws-mode" label={t("misc.demo")}>
                <Select name="mode">
                  <option value="live">{t("adm.mode.live")}</option>
                  <option value="demo">{t("adm.mode.demo")}</option>
                </Select>
              </Field>
              <Button type="submit" variant="secondary" disabled={!reauthed}>
                {t("action.create")}
              </Button>
            </form>
          </CardBody>
        </Card>
        <Card id="branding" className="scroll-mt-20">
          <CardHeader>
            <CardTitle>{t("adm.branding")}</CardTitle>
          </CardHeader>
          <CardBody>
            <form
              className="space-y-3"
              onSubmit={async (e) => {
                e.preventDefault();
                const f = new FormData(e.currentTarget);
                const r = await api("/api/admin/branding", {
                  body: {
                    orgName: String(f.get("org") || "") || null,
                    footerLabel: String(f.get("label") || "") || null,
                  },
                });
                if (!r.ok) return handle(r.error);
                announce(t("action.saved"));
              }}
            >
              <Field id="b-org" label={t("adm.orgName")}>
                <Input name="org" defaultValue={branding.orgName ?? ""} maxLength={120} />
              </Field>
              <Field id="b-label" label={t("adm.footerLabel")}>
                <Input name="label" defaultValue={branding.footerLabel ?? ""} maxLength={120} />
              </Field>
              <Button type="submit" disabled={!reauthed}>
                {t("action.save")}
              </Button>
            </form>
          </CardBody>
        </Card>
      </div>
      <BrandingAssetsCard
        assets={brandAssets}
        orgName={branding.orgName}
        enabled={reauthed}
        onError={handle}
      />
      <Card id="role-mappings" className="scroll-mt-20">
        <CardHeader>
          <div>
            <CardTitle>{t("adm.roleMappings")}</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">{t("adm.roleMappingsIntro")}</p>
          </div>
        </CardHeader>
        <CardBody className="space-y-3">
          <ul className="divide-y divide-border text-sm">
            {mappings.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-2 py-2">
                <code>{m.appRoleValue}</code>
                <span>{workspaces.find((w) => w.id === m.workspaceId)?.name}</span>
                <span className="text-xs text-muted-foreground">{m.capabilities.join(", ")}</span>
                <Button
                  size="iconSm"
                  variant="ghost"
                  className="ml-auto"
                  aria-label={`${t("action.remove")}: ${m.appRoleValue}`}
                  disabled={!reauthed}
                  onClick={async () => {
                    const r = await api(`/api/admin/role-mappings/${m.id}`, { method: "DELETE" });
                    if (!r.ok) return handle(r.error);
                    void load();
                  }}
                >
                  <Trash2 aria-hidden />
                </Button>
              </li>
            ))}
          </ul>
          <form
            className="grid gap-3 sm:grid-cols-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const r = await api("/api/admin/role-mappings", {
                body: {
                  workspaceId: f.get("ws"),
                  appRoleValue: f.get("role"),
                  capabilities: f.getAll("cap").map(String),
                },
              });
              if (!r.ok) return handle(r.error);
              void load();
            }}
          >
            <Field id="rm-ws" label={t("adm.workspace")}>
              <Select name="ws">
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field id="rm-role" label={t("adm.appRole")}>
              <Input name="role" required maxLength={120} pattern="[A-Za-z0-9._-]+" />
            </Field>
            <fieldset className="grid gap-1 sm:col-span-3 sm:grid-cols-3">
              <legend className="mb-1 text-sm font-medium">{t("ws.members")}</legend>
              {capabilities.map((c) => (
                <Checkbox
                  key={c}
                  name="cap"
                  value={c}
                  label={tx(`capl.${c}`)}
                  defaultChecked={c === "tenant.read"}
                />
              ))}
            </fieldset>
            <div>
              <Button type="submit" variant="secondary" disabled={!reauthed}>
                {t("action.add")}
              </Button>
            </div>
          </form>
        </CardBody>
      </Card>
    </div>
  );
}
