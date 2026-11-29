"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert } from "@/components/ui/alert";
import { Dialog } from "@/components/ui/dialog";
import { BrandMark } from "@/components/brand";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, type ApiError } from "@/lib/api-client";
import type { BrandingKind, PublishedBranding } from "@/lib/branding";
import type { MessageKey } from "@/lib/i18n";

const MAX_BYTES = 1024 * 1024;
const ACCEPT = "image/png,image/jpeg,image/webp";
const SLOTS: Array<{ kind: BrandingKind; label: MessageKey; hint: MessageKey }> = [
  { kind: "logo", label: "adm.logo", hint: "adm.logoHint" },
  { kind: "logo_dark", label: "adm.logoDark", hint: "adm.logoDarkHint" },
  { kind: "icon", label: "adm.icon", hint: "adm.iconHint" },
];

type Pending = { file: File; url: string };

function toBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

/**
 * Installation-level organization logo, optional dark-background logo and optional square icon.
 * Selected files are previewed locally (object URLs) and sent only when the admin presses Save;
 * the server validates, normalizes and audits each one. Reset restores every TenantOps default.
 */
export function BrandingAssetsCard({
  assets,
  orgName,
  enabled,
  onError,
}: {
  assets: PublishedBranding;
  orgName: string | null;
  enabled: boolean;
  onError: (e: ApiError) => void;
}) {
  const { t, announce } = useI18n();
  const errText = useErrorText();
  const router = useRouter();
  const [pending, setPending] = React.useState<Partial<Record<BrandingKind, Pending>>>({});
  const [localError, setLocalError] = React.useState<string | null>(null);
  const [serverError, setServerError] = React.useState<ApiError | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [confirmReset, setConfirmReset] = React.useState(false);
  const inputs = React.useRef<Partial<Record<BrandingKind, HTMLInputElement | null>>>({});

  // Object URLs are revoked when replaced, cleared or when the card unmounts.
  const pendingRef = React.useRef(pending);
  React.useEffect(() => {
    pendingRef.current = pending;
  }, [pending]);
  React.useEffect(
    () => () => Object.values(pendingRef.current).forEach((p) => p && URL.revokeObjectURL(p.url)),
    [],
  );

  const select = (kind: BrandingKind, file: File | undefined) => {
    setLocalError(null);
    setServerError(null);
    if (!file) return;
    if (!ACCEPT.split(",").includes(file.type)) return setLocalError(t("err.image_type_unsupported"));
    if (file.size > MAX_BYTES) return setLocalError(t("err.image_too_large"));
    setPending((p) => {
      if (p[kind]) URL.revokeObjectURL(p[kind]!.url);
      return { ...p, [kind]: { file, url: URL.createObjectURL(file) } };
    });
  };
  const clear = (kind: BrandingKind) => {
    setPending((p) => {
      if (p[kind]) URL.revokeObjectURL(p[kind]!.url);
      const next = { ...p };
      delete next[kind];
      return next;
    });
    const el = inputs.current[kind];
    if (el) el.value = "";
  };

  const save = async () => {
    setBusy(true);
    setServerError(null);
    for (const slot of SLOTS) {
      const item = pending[slot.kind];
      if (!item) continue;
      const r = await api(`/api/admin/branding/assets`, {
        body: {
          kind: slot.kind,
          filename: item.file.name.slice(0, 200),
          contentType: item.file.type,
          data: await toBase64(item.file),
        },
      });
      if (!r.ok) {
        setBusy(false);
        setServerError(r.error);
        return onError(r.error);
      }
      clear(slot.kind);
    }
    setBusy(false);
    announce(t("adm.brandSaved"));
    router.refresh();
  };

  const reset = async () => {
    setBusy(true);
    const r = await api(`/api/admin/branding/assets/reset`, { body: {} });
    setBusy(false);
    setConfirmReset(false);
    if (!r.ok) {
      setServerError(r.error);
      return onError(r.error);
    }
    Object.values(pending).forEach((x) => x && URL.revokeObjectURL(x.url));
    setPending({});
    announce(t("adm.brandResetDone"));
    router.refresh();
  };

  const view = (kind: BrandingKind) => pending[kind]?.url ?? assets[kind]?.url ?? null;
  const logo = view("logo");
  const logoDark = view("logo_dark");
  const hasSaved = Boolean(assets.logo || assets.logo_dark || assets.icon);
  const hasPending = Object.keys(pending).length > 0;
  const alt = orgName ? t("brand.orgLogoAltNamed", { name: orgName }) : t("brand.orgLogoAlt");

  return (
    <Card id="organization-logo" className="scroll-mt-20">
      <CardHeader>
        <div>
          <CardTitle>{t("adm.brandAssets")}</CardTitle>
          <p className="mt-1 text-sm text-muted-foreground">{t("adm.brandAssetsIntro")}</p>
        </div>
      </CardHeader>
      <CardBody className="space-y-5">
        <div className="grid gap-4 md:grid-cols-3">
          {SLOTS.map((slot) => {
            const id = `brand-${slot.kind}`;
            const current = assets[slot.kind];
            return (
              <div key={slot.kind} className="space-y-2 rounded-lg border border-border p-3">
                <label htmlFor={id} className="block text-sm font-medium">
                  {t(slot.label)}
                </label>
                <p id={`${id}-hint`} className="text-xs text-muted-foreground">
                  {t(slot.hint)}
                </p>
                <p className="text-xs">
                  {pending[slot.kind]
                    ? t("adm.brandUnsaved", { name: pending[slot.kind]!.file.name })
                    : current
                      ? t("adm.brandCurrent", { width: current.width, height: current.height })
                      : t("adm.brandDefault")}
                </p>
                <input
                  ref={(el) => {
                    inputs.current[slot.kind] = el;
                  }}
                  id={id}
                  type="file"
                  accept={ACCEPT}
                  aria-describedby={`${id}-hint`}
                  disabled={!enabled || busy}
                  onChange={(e) => select(slot.kind, e.target.files?.[0])}
                  className="block w-full text-xs file:mr-2 file:rounded-md file:border file:border-border-strong file:bg-surface file:px-2 file:py-1 file:text-foreground"
                />
                {pending[slot.kind] ? (
                  <Button variant="ghost" size="sm" onClick={() => clear(slot.kind)}>
                    {t("adm.brandRemoveSelection")}
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>

        <figure className="space-y-2" aria-labelledby="brand-preview-caption">
          <figcaption id="brand-preview-caption" className="text-sm font-medium">
            {t("adm.brandPreview")}
          </figcaption>
          <p className="text-xs text-muted-foreground">{t("adm.brandPreviewHint")}</p>
          <div className="grid gap-3 sm:grid-cols-2">
            {/* Fixed colors: the preview shows both themes regardless of the admin's own theme. */}
            <PreviewHeader tone="light" logo={logo} alt={alt} label={t("adm.brandPreviewLight")} />
            <PreviewHeader
              tone="dark"
              logo={logoDark ?? logo}
              plate={!logoDark}
              alt={alt}
              label={t("adm.brandPreviewDark")}
            />
          </div>
        </figure>

        {localError ? (
          <Alert tone="danger" live>
            {localError}
          </Alert>
        ) : null}
        {serverError ? (
          <Alert tone="danger" live>
            {errText(serverError)}
          </Alert>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button onClick={save} disabled={!enabled || busy || !hasPending}>
            {t("adm.brandSaveAssets")}
          </Button>
          <Button
            variant="secondary"
            onClick={() => setConfirmReset(true)}
            disabled={!enabled || busy || !hasSaved}
          >
            {t("adm.brandReset")}
          </Button>
        </div>
      </CardBody>
      <Dialog
        open={confirmReset}
        onOpenChange={setConfirmReset}
        title={t("adm.brandReset")}
        description={t("adm.brandResetConfirm")}
        closeLabel={t("action.close")}
      >
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={() => setConfirmReset(false)}>
            {t("action.cancel")}
          </Button>
          <Button variant="danger" onClick={reset} disabled={busy}>
            {t("adm.brandReset")}
          </Button>
        </div>
      </Dialog>
    </Card>
  );
}

function PreviewHeader({
  tone,
  logo,
  plate,
  alt,
  label,
}: {
  tone: "light" | "dark";
  logo: string | null;
  plate?: boolean;
  alt: string;
  label: string;
}) {
  const dark = tone === "dark";
  return (
    <div
      data-brand-preview={tone}
      className="space-y-3 rounded-lg border p-4"
      style={{
        background: dark ? "#161b22" : "#ffffff",
        borderColor: dark ? "#2c3440" : "#d6dbe3",
        color: dark ? "#e7ebf0" : "#14181f",
        ["--brand-spine" as string]: dark ? "#6ea4f0" : "#1f5fbf",
        ["--brand-arm" as string]: dark ? "#4a7fd0" : "#5b8ddb",
      }}
    >
      <p className="text-xs" style={{ color: dark ? "#a3adbb" : "#4f5868" }}>
        {label}
      </p>
      <div className="flex min-h-12 items-center gap-3">
        {/* Same contract as the header and sign-in page: the logo replaces the T mark. */}
        <span className="inline-flex items-center gap-2 text-sm font-semibold">
          {logo ? (
            <span
              className="inline-flex items-center rounded-md"
              style={plate ? { background: "#f3f5f8", padding: "4px 8px" } : undefined}
            >
              {/* eslint-disable-next-line @next/next/no-img-element -- local object URL or same-origin asset */}
              <img
                src={logo}
                alt={alt}
                className="block h-auto max-h-10 w-auto max-w-[10rem] object-contain"
              />
            </span>
          ) : (
            <BrandMark className="size-5" />
          )}
          TenantOps
        </span>
      </div>
    </div>
  );
}
