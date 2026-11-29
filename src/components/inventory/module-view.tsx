"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, type ApiError } from "@/lib/api-client";
import { InventoryTable, type InventoryRow } from "./inventory-table";
import { DeepScanDialog } from "./deep-scan-dialog";
import type { MessageKey } from "@/lib/i18n";

export type ActionSet = "users" | "recycle" | "sites" | "groups" | "devices" | null;

export type TabConfig = {
  id: string;
  label: MessageKey;
  source: string;
  fixedFilters?: Record<string, string>;
  actions?: ActionSet;
  note?: MessageKey;
  noteTone?: "info" | "warning";
  /** Snapshot-scoped report rows without entity identity (no selection, no actions). */
  view?: "inventory" | "report_rows";
  scopePrefix?: string;
};

export type ModuleViewProps = {
  workspaceId: string;
  tabs: TabConfig[];
  capabilities: Record<string, string>;
  canExport: boolean;
  allowed: {
    identity: boolean;
    licenses: boolean;
    groups: boolean;
    devices: boolean;
    previews: boolean;
    scans: boolean;
  };
  skus?: Array<{ skuId: string; skuPartNumber: string }>;
};

function usePreview(workspaceId: string) {
  const router = useRouter();
  const [error, setError] = React.useState<ApiError | null>(null);
  const [busy, setBusy] = React.useState(false);
  const create = async (body: unknown) => {
    setBusy(true);
    setError(null);
    const r = await api<{ previewId: string }>(`/api/w/${workspaceId}/previews`, { body });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    router.push(`/w/${workspaceId}/operations/${r.data.previewId}`);
  };
  return { create, error, busy, setError };
}

export function ModuleView(p: ModuleViewProps) {
  const { t } = useI18n();
  const [tab, setTab] = React.useState(p.tabs[0]!.id);
  const [refreshKey, setRefreshKey] = React.useState(0);
  return (
    <Tabs value={tab} onValueChange={setTab}>
      {p.tabs.length > 1 ? (
        <TabsList aria-label={t("action.select")}>
          {p.tabs.map((tb) => (
            <TabsTrigger key={tb.id} value={tb.id}>
              {t(tb.label)}
            </TabsTrigger>
          ))}
        </TabsList>
      ) : null}
      {p.tabs.map((tb) => (
        <TabsContent key={tb.id} value={tb.id} className="space-y-3">
          {tb.note ? <Alert tone={tb.noteTone ?? "info"}>{t(tb.note)}</Alert> : null}
          <InventoryTable
            workspaceId={p.workspaceId}
            source={tb.source}
            view={tb.view}
            caption={t(tb.label)}
            fixedFilters={tb.fixedFilters}
            scopePrefix={tb.scopePrefix}
            capability={p.capabilities[tb.source] ?? null}
            relatedCapabilities={p.capabilities}
            canExport={p.canExport}
            refreshKey={refreshKey}
            selectable={Boolean(tb.actions) && (p.allowed.previews || p.allowed.scans)}
            actions={
              tb.actions
                ? (rows, clear) => (
                    <Actions
                      set={tb.actions!}
                      rows={rows}
                      clear={clear}
                      {...p}
                      onDone={() => setRefreshKey((k) => k + 1)}
                    />
                  )
                : undefined
            }
          />
        </TabsContent>
      ))}
    </Tabs>
  );
}

function Actions({
  set,
  rows,
  clear,
  workspaceId,
  allowed,
  skus,
  onDone,
}: ModuleViewProps & {
  set: Exclude<ActionSet, null>;
  rows: InventoryRow[];
  clear: () => void;
  onDone: () => void;
}) {
  const { t, announce } = useI18n();
  const errText = useErrorText();
  const pv = usePreview(workspaceId);
  const [dialog, setDialog] = React.useState<
    null | "license" | "exception" | "trim" | "group" | "versions" | "recycleBeta"
  >(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const ids = rows.map((r) => r.externalId);
  const err = pv.error ? (
    <Alert tone="danger" live>
      {errText(pv.error)}
    </Alert>
  ) : null;

  if (set === "users") {
    return (
      <>
        {allowed.identity && allowed.previews ? (
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={pv.busy}
              onClick={() => pv.create({ kind: "identity.block", userIds: ids.slice(0, 20) })}
            >
              {t("users.blockSelected")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={pv.busy}
              onClick={() => pv.create({ kind: "identity.unblock", userIds: ids.slice(0, 20) })}
            >
              {t("users.unblockSelected")}
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={pv.busy}
              onClick={() => pv.create({ kind: "identity.revoke_sessions", userIds: ids.slice(0, 20) })}
            >
              {t("users.revokeSelected")}
            </Button>
          </>
        ) : null}
        {allowed.licenses && allowed.previews ? (
          <>
            <Button size="sm" variant="secondary" onClick={() => setDialog("license")}>
              {t("users.removeLicense")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setDialog("exception")}>
              {t("users.exception")}
            </Button>
          </>
        ) : null}
        {err}
        <Dialog
          open={dialog === "license"}
          onOpenChange={(o) => !o && setDialog(null)}
          title={t("users.removeLicense")}
          closeLabel={t("action.close")}
        >
          <form
            className="space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              const sku = String(new FormData(e.currentTarget).get("sku"));
              void pv.create({
                kind: "license.change",
                changes: ids.slice(0, 50).map((userId) => ({ userId, removeSkuIds: [sku], addSkuIds: [] })),
              });
            }}
          >
            <Alert tone="info">{t("ops.licenseNote")}</Alert>
            <Field id="sku" label={t("col.sku")}>
              <Select name="sku" required>
                {(skus ?? []).map((s) => (
                  <option key={s.skuId} value={s.skuId}>
                    {s.skuPartNumber}
                  </option>
                ))}
              </Select>
            </Field>
            {err}
            <Button type="submit" disabled={pv.busy}>
              {t("action.continue")}
            </Button>
          </form>
        </Dialog>
        <Dialog
          open={dialog === "exception"}
          onOpenChange={(o) => !o && setDialog(null)}
          title={t("users.exception")}
          closeLabel={t("action.close")}
        >
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              const reason = String(new FormData(e.currentTarget).get("reason"));
              for (const id of ids) {
                const r = await api(`/api/w/${workspaceId}/exceptions`, { body: { externalId: id, reason } });
                if (!r.ok) return pv.setError(r.error);
              }
              setDialog(null);
              clear();
              announce(t("action.saved"));
              onDone();
            }}
          >
            <Field id="reason" label={t("users.exceptionReason")}>
              <Input name="reason" required maxLength={300} />
            </Field>
            {err}
            <Button type="submit">{t("action.save")}</Button>
          </form>
        </Dialog>
      </>
    );
  }

  if (set === "recycle") {
    const sites = [...new Set(rows.map((r) => String(r.data.siteUrl)))];
    return (
      <>
        <Button
          size="sm"
          variant="secondary"
          disabled={pv.busy || sites.length !== 1 || !allowed.previews}
          onClick={() =>
            pv.create({
              kind: "sp.recycle_purge",
              siteUrl: sites[0],
              itemIds: rows.slice(0, 500).map((r) => String(r.data.id)),
            })
          }
        >
          {t("sp.purgeSelected")}
        </Button>
        {sites.length > 1 ? <span className="text-xs text-muted-foreground">{t("sp.site")}: 1</span> : null}
        {err}
      </>
    );
  }

  if (set === "sites") {
    // Graph site rows carry webUrl. A listed site is only a scope for read scans and previews;
    // every server-side guard (host, inventory, retention, preview, approval) still applies.
    const urls = rows.map((r) => String(r.data.webUrl ?? r.data.url ?? r.externalId)).slice(0, 50);
    return (
      <>
        {allowed.scans ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={async () => {
              const r = await api<{ jobId: string }>(`/api/w/${workspaceId}/refresh`, {
                body: {
                  sources: [
                    "sharepoint.libraries",
                    "sharepoint.recycle_bin",
                    "sharepoint.retention_evidence",
                  ],
                  siteUrls: urls,
                },
              });
              const text = r.ok ? t("sp.scanQueued", { count: urls.length }) : (errText(r.error) ?? "");
              setMsg(text);
              announce(text);
            }}
          >
            {t("sp.scanSelected")}
          </Button>
        ) : null}
        {allowed.scans ? (
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={rows.length > 50}
              onClick={async () => {
                const r = await api<{ jobId: string }>(`/api/w/${workspaceId}/deep-scan`, {
                  body: { kind: "libraries", siteIds: rows.map((x) => String(x.data.id)).slice(0, 50) },
                });
                const text = r.ok ? t("deep.libraries.queued") : (errText(r.error) ?? "");
                setMsg(text);
                announce(text);
              }}
            >
              {t("deep.libraries.open")}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setDialog("versions")}>
              {t("deep.versions.open")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setDialog("recycleBeta")}>
              {t("deep.recycle.open")}
            </Button>
          </>
        ) : null}
        {allowed.scans && urls.length === 1 ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={async () => {
              // Microsoft writes a CSV into the report library: explicit consent first.
              if (!window.confirm(t("sp.versionReportConfirm"))) return;
              const r = await api(`/api/w/${workspaceId}/version-report`, {
                body: { siteUrl: urls[0], acknowledgeRemoteWrite: true },
              });
              const text = r.ok ? t("sp.versionReportNote") : (errText(r.error) ?? "");
              setMsg(text);
              announce(text);
            }}
          >
            {t("sp.versionReport")}
          </Button>
        ) : null}
        {allowed.previews && urls.length === 1 ? (
          <Button size="sm" variant="secondary" onClick={() => setDialog("trim")}>
            {t("sp.trim")}
          </Button>
        ) : null}
        {msg ? (
          <span className="text-xs" role="status">
            {msg}
          </span>
        ) : null}
        {err}
        <DeepScanDialog
          kind={dialog === "recycleBeta" ? "recycle_beta" : "file_versions"}
          open={dialog === "versions" || dialog === "recycleBeta"}
          onClose={() => setDialog(null)}
          rows={rows}
          workspaceId={workspaceId}
        />
        <TrimDialog
          open={dialog === "trim"}
          onClose={() => setDialog(null)}
          onSubmit={(policy) => pv.create({ kind: "sp.version_trim", siteUrl: urls[0], policy })}
          error={err}
          busy={pv.busy}
        />
      </>
    );
  }

  if (set === "devices") {
    return (
      <>
        <Button
          size="sm"
          variant="secondary"
          disabled={pv.busy || !allowed.devices || !allowed.previews}
          onClick={() => pv.create({ kind: "intune.sync", deviceIds: ids.slice(0, 50) })}
        >
          {t("dev.sync")}
        </Button>
        {err}
      </>
    );
  }

  // groups
  const g = rows[0];
  const readOnlyReason = g
    ? g.data.onPremisesSyncEnabled
      ? t("err.synced_group")
      : g.data.membershipType === "dynamic"
        ? t("err.dynamic_membership")
        : g.data.isAssignableToRole
          ? t("err.role_assignable_group")
          : !["security", "microsoft365"].includes(String(g.data.kind))
            ? t("err.unsupported_group_type")
            : null
    : null;
  return (
    <>
      {rows.length === 1 && !readOnlyReason && allowed.groups && allowed.previews ? (
        <Button size="sm" variant="secondary" onClick={() => setDialog("group")}>
          {t("grp.addMember")} / {t("grp.removeMember")}
        </Button>
      ) : readOnlyReason ? (
        <span className="text-xs">{t("grp.readOnly", { reason: readOnlyReason })}</span>
      ) : null}
      {err}
      <Dialog
        open={dialog === "group"}
        onOpenChange={(o) => !o && setDialog(null)}
        title={String(g?.data.displayName ?? "")}
        closeLabel={t("action.close")}
      >
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const userIds = String(f.get("ids"))
              .split(/[\s,;]+/)
              .filter(Boolean)
              .slice(0, 50);
            void pv.create({ kind: String(f.get("kind")), groupId: g!.externalId, userIds });
          }}
        >
          <Field id="kind" label={t("ops.kind")}>
            <Select name="kind">
              <option value="group.member_add">{t("grp.addMember")}</option>
              <option value="group.member_remove">{t("grp.removeMember")}</option>
              <option value="group.owner_add">{t("grp.addOwner")}</option>
              <option value="group.owner_remove">{t("grp.removeOwner")}</option>
            </Select>
          </Field>
          <Field id="ids" label={t("grp.userId")}>
            <Textarea name="ids" required rows={3} />
          </Field>
          {Number(g?.data.licenseCount ?? 0) > 0 ? (
            <Alert tone="warning">{t("ops.groupLicenseNote")}</Alert>
          ) : null}
          {err}
          <Button type="submit" disabled={pv.busy}>
            {t("action.continue")}
          </Button>
        </form>
      </Dialog>
    </>
  );
}

function TrimDialog({
  open,
  onClose,
  onSubmit,
  error,
  busy,
}: {
  open: boolean;
  onClose: () => void;
  onSubmit: (policy: Record<string, unknown>) => void;
  error: React.ReactNode;
  busy: boolean;
}) {
  const { t } = useI18n();
  const [mode, setMode] = React.useState("automatic");
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => !o && onClose()}
      title={t("sp.trim")}
      closeLabel={t("action.close")}
    >
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          onSubmit(
            mode === "automatic"
              ? { mode }
              : mode === "delete_before_days"
                ? { mode, days: Number(f.get("days")) }
                : {
                    mode,
                    majorVersionLimit: Number(f.get("major")),
                    majorWithMinorVersionsLimit: Number(f.get("minor") ?? 0),
                  },
          );
        }}
      >
        <Alert tone="warning">{t("ops.permanent")}</Alert>
        <Alert tone="info">{t("ops.retentionNote")}</Alert>
        <Field id="mode" label={t("sp.policy")}>
          <Select value={mode} onChange={(e) => setMode(e.target.value)}>
            <option value="automatic">{t("sp.policy.automatic")}</option>
            <option value="delete_before_days">{t("sp.policy.delete_before_days")}</option>
            <option value="count_limit">{t("sp.policy.count_limit")}</option>
          </Select>
        </Field>
        {mode === "delete_before_days" ? (
          <Field id="days" label={t("sp.days")}>
            <Input name="days" type="number" min={30} max={36500} required defaultValue={365} />
          </Field>
        ) : null}
        {mode === "count_limit" ? (
          <>
            <Field id="major" label={t("sp.majorLimit")}>
              <Input name="major" type="number" min={1} max={50000} required defaultValue={100} />
            </Field>
            <Field id="minor" label={t("sp.minorLimit")}>
              <Input name="minor" type="number" min={0} max={50000} defaultValue={0} />
            </Field>
          </>
        ) : null}
        {error}
        <Button type="submit" disabled={busy}>
          {t("action.continue")}
        </Button>
      </form>
    </Dialog>
  );
}
