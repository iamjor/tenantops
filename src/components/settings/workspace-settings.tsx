"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SectionNav } from "@/components/section-nav";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, Select, Checkbox } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { ReauthPanel } from "@/components/ops/reauth";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, type ApiError } from "@/lib/api-client";

type Settings = Record<string, unknown> & {
  timezone: string;
  requireMfa: boolean;
  inactiveDays: number;
  licenseHeadroomWarn: number;
  mailboxWarnPercent: number;
  storageWarnPercent: number;
  deletedUserUrgentDays: number;
  credentialExpiryWarnDays: number;
  chatRetentionDays: number;
  refreshSchedule: { enabled: boolean; intervalHours: number } | null;
};
type Member = {
  userId: string;
  displayName: string;
  email?: string;
  kind: string;
  capabilities?: string[];
  source?: string;
};
type User = { id: string; displayName: string; email: string; role: string; status: string };
type Protected = { id: string; targetType: string; externalId: string; label: string; reason: string };

export function WorkspaceSettings({
  workspaceId,
  settings,
  version,
  capabilities,
  zones,
  recentReauth,
  identityKind,
  entraStepUpAvailable,
}: {
  workspaceId: string;
  settings: Settings;
  version: number;
  capabilities: string[];
  zones: string[];
  recentReauth: boolean;
  identityKind: "local" | "entra";
  entraStepUpAvailable: boolean;
}) {
  const { t, tx, announce } = useI18n();
  const errText = useErrorText();
  const [ver, setVer] = React.useState(version);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [reauthed, setReauthed] = React.useState(recentReauth);
  const [members, setMembers] = React.useState<Member[]>([]);
  const [users, setUsers] = React.useState<User[]>([]);
  const [prot, setProt] = React.useState<Protected[]>([]);
  const handle = (e: ApiError) => {
    if (e.code === "reauth_required") setReauthed(false);
    setError(e);
  };
  const load = React.useCallback(async () => {
    const [m, u, p] = await Promise.all([
      api<{ items: Member[] }>(`/api/w/${workspaceId}/members`),
      api<{ items: User[] }>(`/api/admin/users`),
      api<{ items: Protected[] }>(`/api/w/${workspaceId}/protected`),
    ]);
    if (m.ok) setMembers(m.data.items);
    if (u.ok) setUsers(u.data.items);
    if (p.ok) setProt(p.data.items);
  }, [workspaceId]);
  useLoad(load);
  const num = (f: FormData, k: string) => Number(f.get(k));
  return (
    <div className="space-y-6">
      <SectionNav
        label={t("docs.onThisPage")}
        items={[
          { id: "general", label: t("ws.general") },
          { id: "members", label: t("ws.members") },
          { id: "protected", label: t("ws.protected") },
        ]}
      />
      {!reauthed ? (
        <Card>
          <CardBody>
            <ReauthPanel
              kind={identityKind}
              entraStepUpAvailable={entraStepUpAvailable}
              returnTo={`/w/${workspaceId}/settings`}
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
      <Card id="general" className="scroll-mt-20">
        <CardHeader>
          <CardTitle>{t("ws.general")}</CardTitle>
        </CardHeader>
        <CardBody>
          <form
            className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const f = new FormData(e.currentTarget);
              const r = await api<{ version: number }>(`/api/w/${workspaceId}/settings`, {
                method: "PATCH",
                body: {
                  version: ver,
                  settings: {
                    timezone: String(f.get("timezone")),
                    requireMfa: f.get("requireMfa") === "on",
                    inactiveDays: num(f, "inactiveDays"),
                    licenseHeadroomWarn: num(f, "headroom"),
                    mailboxWarnPercent: num(f, "mailbox"),
                    storageWarnPercent: num(f, "storage"),
                    deletedUserUrgentDays: num(f, "deleted"),
                    credentialExpiryWarnDays: num(f, "cred"),
                    chatRetentionDays: num(f, "chat"),
                    refreshSchedule:
                      f.get("schedule") === "on"
                        ? { enabled: true, intervalHours: num(f, "interval") }
                        : null,
                  },
                },
              });
              if (!r.ok) return handle(r.error);
              setVer(r.data.version);
              setError(null);
              announce(t("action.saved"));
            }}
          >
            <Field id="s-tz" label={t("ws.timezone")}>
              <Select name="timezone" defaultValue={settings.timezone}>
                {zones.map((z) => (
                  <option key={z} value={z}>
                    {z}
                  </option>
                ))}
              </Select>
            </Field>
            <Field id="s-inactive" label={t("ws.inactiveDays")}>
              <Input
                name="inactiveDays"
                type="number"
                min={14}
                max={730}
                defaultValue={settings.inactiveDays}
              />
            </Field>
            <Field id="s-headroom" label={t("ws.headroom")}>
              <Input
                name="headroom"
                type="number"
                min={0}
                max={1000}
                defaultValue={settings.licenseHeadroomWarn}
              />
            </Field>
            <Field id="s-mbx" label={t("ws.mailboxWarn")}>
              <Input
                name="mailbox"
                type="number"
                min={50}
                max={100}
                defaultValue={settings.mailboxWarnPercent}
              />
            </Field>
            <Field id="s-sto" label={t("ws.storageWarn")}>
              <Input
                name="storage"
                type="number"
                min={50}
                max={100}
                defaultValue={settings.storageWarnPercent}
              />
            </Field>
            <Field id="s-del" label={t("ws.deletedUrgent")}>
              <Input
                name="deleted"
                type="number"
                min={1}
                max={29}
                defaultValue={settings.deletedUserUrgentDays}
              />
            </Field>
            <Field id="s-cred" label={t("ws.credWarn")}>
              <Input
                name="cred"
                type="number"
                min={7}
                max={180}
                defaultValue={settings.credentialExpiryWarnDays}
              />
            </Field>
            <Field id="s-chat" label={t("ws.chatRetention")}>
              <Input name="chat" type="number" min={1} max={365} defaultValue={settings.chatRetentionDays} />
            </Field>
            <div className="space-y-2 sm:col-span-2 lg:col-span-3">
              <Checkbox name="requireMfa" label={t("ws.requireMfa")} defaultChecked={settings.requireMfa} />
              <div className="flex flex-wrap items-end gap-3">
                <Checkbox
                  name="schedule"
                  label={t("ws.schedule")}
                  defaultChecked={Boolean(settings.refreshSchedule?.enabled)}
                />
                <Field id="s-int" label={t("ws.scheduleInterval")}>
                  <Input
                    name="interval"
                    type="number"
                    min={1}
                    max={168}
                    defaultValue={settings.refreshSchedule?.intervalHours ?? 24}
                    className="w-28"
                  />
                </Field>
              </div>
              <p className="text-xs text-muted-foreground">{t("ws.scheduleNote")}</p>
            </div>
            <div>
              <Button type="submit" disabled={!reauthed}>
                {t("action.save")}
              </Button>
            </div>
          </form>
        </CardBody>
      </Card>
      <Card id="members" className="scroll-mt-20">
        <CardHeader>
          <CardTitle>{t("ws.members")}</CardTitle>
        </CardHeader>
        <CardBody className="space-y-3">
          <ul className="space-y-3">
            {members.map((m) => (
              <li key={m.userId} className="rounded-md border border-border p-3">
                <form
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const caps = new FormData(e.currentTarget).getAll("cap").map(String);
                    const r = await api(`/api/w/${workspaceId}/members`, {
                      body: { userId: m.userId, capabilities: caps },
                    });
                    if (!r.ok) return handle(r.error);
                    announce(t("action.saved"));
                    void load();
                  }}
                >
                  <div className="mb-2 flex flex-wrap items-center gap-2">
                    <span className="font-medium">{m.displayName}</span>
                    <span className="text-xs text-muted-foreground">{m.email}</span>
                    <span className="text-xs text-muted-foreground">{m.source}</span>
                  </div>
                  <fieldset className="grid gap-1 sm:grid-cols-2 lg:grid-cols-3">
                    <legend className="sr-only">{m.displayName}</legend>
                    {capabilities.map((c) => (
                      <Checkbox
                        key={c}
                        name="cap"
                        value={c}
                        label={tx(`capl.${c}`)}
                        defaultChecked={m.capabilities?.includes(c)}
                      />
                    ))}
                  </fieldset>
                  <div className="mt-2 flex gap-2">
                    <Button type="submit" size="sm" disabled={!reauthed}>
                      {t("action.save")}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="text-danger"
                      disabled={!reauthed}
                      onClick={async () => {
                        const r = await api(`/api/w/${workspaceId}/members/${m.userId}`, {
                          method: "DELETE",
                        });
                        if (!r.ok) return handle(r.error);
                        void load();
                      }}
                    >
                      {t("action.remove")}
                    </Button>
                  </div>
                </form>
              </li>
            ))}
          </ul>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const userId = String(new FormData(e.currentTarget).get("user"));
              const r = await api(`/api/w/${workspaceId}/members`, {
                body: { userId, capabilities: ["tenant.read", "tasks.manage"] },
              });
              if (!r.ok) return handle(r.error);
              void load();
            }}
          >
            <Field id="add-member" label={t("ws.addMember")}>
              <Select name="user">
                {users
                  .filter((u) => u.status === "active" && !members.some((m) => m.userId === u.id))
                  .map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.displayName} ({u.email})
                    </option>
                  ))}
              </Select>
            </Field>
            <Button type="submit" variant="secondary" disabled={!reauthed}>
              {t("action.add")}
            </Button>
          </form>
        </CardBody>
      </Card>
      <Card id="protected" className="scroll-mt-20">
        <CardHeader>
          <div>
            <CardTitle>{t("ws.protected")}</CardTitle>
            <p className="mt-1 text-sm text-muted-foreground">{t("ws.protectedIntro")}</p>
          </div>
        </CardHeader>
        <CardBody className="space-y-3">
          <ul className="divide-y divide-border text-sm">
            {prot.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-2 py-2">
                <span className="font-medium">{p.label}</span>
                <code className="text-xs">{p.externalId}</code>
                <span className="text-xs text-muted-foreground">{p.reason}</span>
                <Button
                  size="iconSm"
                  variant="ghost"
                  className="ml-auto"
                  aria-label={`${t("action.remove")}: ${p.label}`}
                  disabled={!reauthed}
                  onClick={async () => {
                    const r = await api(`/api/w/${workspaceId}/protected/${p.id}`, { method: "DELETE" });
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
            className="grid gap-2 sm:grid-cols-5 sm:items-end"
            onSubmit={async (e) => {
              e.preventDefault();
              const form = e.currentTarget;
              const f = new FormData(form);
              const r = await api(`/api/w/${workspaceId}/protected`, {
                body: {
                  targetType: f.get("type"),
                  externalId: f.get("id"),
                  label: f.get("label"),
                  reason: f.get("reason"),
                },
              });
              if (!r.ok) return handle(r.error);
              form.reset();
              void load();
            }}
          >
            <Field id="p-type" label={t("ws.targetType")}>
              <Select name="type">
                <option value="user">user</option>
                <option value="group">group</option>
              </Select>
            </Field>
            <Field id="p-id" label={t("ws.objectId")}>
              <Input name="id" required />
            </Field>
            <Field id="p-label" label={t("ws.label")}>
              <Input name="label" required maxLength={200} />
            </Field>
            <Field id="p-reason" label={t("ws.reason")}>
              <Input name="reason" required maxLength={300} />
            </Field>
            <Button type="submit" variant="secondary" disabled={!reauthed}>
              {t("action.add")}
            </Button>
          </form>
        </CardBody>
      </Card>
    </div>
  );
}
