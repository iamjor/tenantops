"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import { Trash2, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, Select, Textarea } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { useFormat } from "@/components/format";
import { api, type ApiError } from "@/lib/api-client";

type Rec = {
  id: string;
  product: string;
  licenseModel: string;
  quantity: number;
  sourceDescription: string;
  evidenceDate: string;
  expiresOn: string | null;
  notes: string | null;
  version: number;
};
const MODELS = ["oem", "retail", "volume", "subscription", "perpetual", "other"] as const;
const TEMPLATE =
  "product,license_model,quantity,source_description,evidence_date,expires_on,notes\r\nWindows 11 Pro,oem,10,Example invoice 2026-001,2026-01-15,,Synthetic example\r\n";

/** Admin-maintained evidence; visibly separate from Microsoft-discovered license data. */
export function EntitlementRegister({ workspaceId, canManage }: { workspaceId: string; canManage: boolean }) {
  const { t, tx, announce } = useI18n();
  const errText = useErrorText();
  const fmt = useFormat();
  const [items, setItems] = React.useState<Rec[] | null>(null);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [msg, setMsg] = React.useState<string | null>(null);
  const load = React.useCallback(async () => {
    const r = await api<{ items: Rec[] }>(`/api/w/${workspaceId}/entitlements`);
    if (r.ok) setItems(r.data.items);
    else setError(r.error);
  }, [workspaceId]);
  useLoad(load);
  const create = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const f = new FormData(form);
    const r = await api(`/api/w/${workspaceId}/entitlements`, {
      body: {
        product: f.get("product"),
        licenseModel: f.get("model"),
        quantity: Number(f.get("quantity")),
        sourceDescription: f.get("source"),
        evidenceDate: f.get("evidenceDate"),
        expiresOn: f.get("expires") || null,
        notes: f.get("notes") || null,
      },
    });
    if (!r.ok) return setError(r.error);
    setError(null);
    form.reset();
    announce(t("action.saved"));
    void load();
  };
  const importCsv = async (file: File) => {
    const r = await api<{ imported: number }>(`/api/w/${workspaceId}/entitlements/import`, {
      body: { csv: await file.text() },
    });
    if (!r.ok) return setError(r.error);
    setMsg(t("lic.importDone", { count: r.data.imported }));
    void load();
  };
  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>{t("lic.register")}</CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">{t("lic.registerIntro")}</p>
        </div>
        <Badge tone="info">{t("misc.estimate")}</Badge>
      </CardHeader>
      <CardBody className="space-y-4">
        {error ? (
          <Alert tone="danger" live>
            {errText(error)}
          </Alert>
        ) : null}
        {msg ? (
          <Alert tone="success" live>
            {msg}
          </Alert>
        ) : null}
        <div
          className="relative overflow-x-auto rounded-md border border-border"
          role="region"
          aria-label={t("lic.register")}
          tabIndex={0}
        >
          <table className="w-full min-w-[640px] text-sm">
            <caption className="sr-only">{t("lic.register")}</caption>
            <thead className="bg-surface-muted text-left">
              <tr>
                {(
                  [
                    "lic.field.product",
                    "lic.field.model",
                    "lic.field.quantity",
                    "lic.field.source",
                    "lic.field.evidenceDate",
                    "lic.field.expires",
                  ] as const
                ).map((k) => (
                  <th key={k} scope="col" className="px-3 py-2">
                    {t(k)}
                  </th>
                ))}
                {canManage ? (
                  <th scope="col" className="px-3 py-2">
                    <span className="sr-only">{t("action.delete")}</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody>
              {(items ?? []).map((r) => (
                <tr key={r.id} className="border-t border-border">
                  <td className="px-3 py-2 font-medium">{r.product}</td>
                  <td className="px-3 py-2">{tx(`lic.model.${r.licenseModel}`)}</td>
                  <td className="px-3 py-2 tabular-nums">{fmt.num(r.quantity)}</td>
                  <td className="px-3 py-2">{r.sourceDescription}</td>
                  <td className="px-3 py-2">{fmt.date(r.evidenceDate)}</td>
                  <td className="px-3 py-2">{r.expiresOn ? fmt.date(r.expiresOn) : "-"}</td>
                  {canManage ? (
                    <td className="px-3 py-2">
                      <Button
                        variant="ghost"
                        size="iconSm"
                        aria-label={`${t("action.delete")}: ${r.product}`}
                        onClick={async () => {
                          const x = await api(`/api/w/${workspaceId}/entitlements/${r.id}`, {
                            method: "DELETE",
                          });
                          if (!x.ok) setError(x.error);
                          void load();
                        }}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    </td>
                  ) : null}
                </tr>
              ))}
              {items && !items.length ? (
                <tr>
                  <td colSpan={7} className="px-3 py-6 text-center text-muted-foreground">
                    {t("misc.none")}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        {canManage ? (
          <>
            <form onSubmit={create} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              <Field id="ent-product" label={t("lic.field.product")}>
                <Input name="product" required maxLength={120} />
              </Field>
              <Field id="ent-model" label={t("lic.field.model")}>
                <Select name="model">
                  {MODELS.map((m) => (
                    <option key={m} value={m}>
                      {tx(`lic.model.${m}`)}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field id="ent-qty" label={t("lic.field.quantity")}>
                <Input name="quantity" type="number" min={0} max={1000000} required />
              </Field>
              <Field id="ent-source" label={t("lic.field.source")}>
                <Input name="source" required maxLength={300} />
              </Field>
              <Field id="ent-date" label={t("lic.field.evidenceDate")}>
                <Input name="evidenceDate" type="date" required />
              </Field>
              <Field id="ent-exp" label={t("lic.field.expires")}>
                <Input name="expires" type="date" />
              </Field>
              <Field id="ent-notes" label={t("lic.field.notes")} className="sm:col-span-2 lg:col-span-3">
                <Textarea name="notes" maxLength={1000} rows={2} />
              </Field>
              <div>
                <Button type="submit">{t("action.add")}</Button>
              </div>
            </form>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <a
                href={`data:text/csv;charset=utf-8,${encodeURIComponent(TEMPLATE)}`}
                download="tenantops-entitlements-template.csv"
              >
                {t("lic.template")}
              </a>
              <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-border-strong px-3 py-1.5 hover:bg-surface-muted">
                <Upload className="size-4" aria-hidden />
                {t("action.import")}
                <input
                  type="file"
                  accept=".csv,text/csv"
                  className="sr-only"
                  onChange={(e) => e.target.files?.[0] && void importCsv(e.target.files[0])}
                />
              </label>
            </div>
          </>
        ) : null}
      </CardBody>
    </Card>
  );
}
