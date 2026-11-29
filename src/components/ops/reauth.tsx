"use client";
import * as React from "react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { PasswordInput } from "@/components/auth/password-input";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, type ApiError } from "@/lib/api-client";

/** Strong reauthentication: password + TOTP for local accounts; Entra step-up for SSO accounts. */
export function ReauthPanel({
  kind,
  entraStepUpAvailable,
  returnTo,
  onDone,
}: {
  kind: "local" | "entra";
  entraStepUpAvailable: boolean;
  returnTo: string;
  onDone: () => void;
}) {
  const { t } = useI18n();
  const errText = useErrorText();
  const [error, setError] = React.useState<ApiError | null>(null);
  const [busy, setBusy] = React.useState(false);
  if (kind === "entra") {
    return entraStepUpAvailable ? (
      <div className="space-y-2">
        <p className="text-sm">{t("auth.reauthIntro")}</p>
        <Button asChild>
          <a href={`/api/auth/entra/start?purpose=reauth&returnTo=${encodeURIComponent(returnTo)}`}>
            {t("auth.reauthEntra")}
          </a>
        </Button>
      </div>
    ) : (
      <Alert tone="warning">{t("auth.reauthEntraUnavailable")}</Alert>
    );
  }
  return (
    <form
      className="space-y-3"
      onSubmit={async (e) => {
        e.preventDefault();
        const f = new FormData(e.currentTarget);
        setBusy(true);
        const r = await api("/api/auth/reauth", {
          body: { password: f.get("password"), code: f.get("code") },
        });
        setBusy(false);
        if (!r.ok) return setError(r.error);
        onDone();
      }}
    >
      <h3 className="font-semibold">{t("auth.reauthTitle")}</h3>
      <p className="text-sm text-muted-foreground">{t("auth.reauthIntro")}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="reauth-password" label={t("auth.password")}>
          <PasswordInput name="password" autoComplete="current-password" required />
        </Field>
        <Field id="reauth-code" label={t("auth.code")}>
          <Input name="code" inputMode="numeric" autoComplete="one-time-code" required maxLength={8} />
        </Field>
      </div>
      {error ? (
        <Alert tone="danger" live>
          {error.reason === "invalid_code" ? t("auth.invalidCode") : errText(error)}
        </Alert>
      ) : null}
      <Button type="submit" disabled={busy}>
        {t("auth.reauthSubmit")}
      </Button>
    </form>
  );
}
