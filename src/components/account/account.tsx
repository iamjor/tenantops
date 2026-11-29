"use client";
import * as React from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Field, Input, Select } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { PasswordInput } from "@/components/auth/password-input";
import { EnrollForm, RecoveryCodes } from "@/components/auth/forms";
import { ReauthPanel } from "@/components/ops/reauth";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { useFormat } from "@/components/format";
import { api, type ApiError } from "@/lib/api-client";

export function AccountPanel({
  user,
  zones,
  otherSessions,
  recentReauth,
  entraStepUpAvailable,
}: {
  user: {
    displayName: string;
    email: string;
    kind: "local" | "entra";
    role: string;
    mfaEnabledAt: string | null;
    mfaRequired: boolean;
    timezone: string;
  };
  zones: string[];
  otherSessions: number;
  recentReauth: boolean;
  entraStepUpAvailable: boolean;
}) {
  const { t, announce } = useI18n();
  const errText = useErrorText();
  const fmt = useFormat();
  const router = useRouter();
  const [error, setError] = React.useState<ApiError | null>(null);
  const [ok, setOk] = React.useState<string | null>(null);
  const [mode, setMode] = React.useState<
    null | "enroll" | "reauth-enroll" | "reauth-disable" | "reauth-regen"
  >(null);
  const [codes, setCodes] = React.useState<string[] | null>(null);
  const [reauthed, setReauthed] = React.useState(recentReauth);
  const mfaMandatory = user.role === "admin" || user.mfaRequired;
  const done = (msg: string) => {
    setOk(msg);
    setError(null);
    announce(msg);
  };
  const afterReauth = async (next: typeof mode) => {
    setReauthed(true);
    if (next === "reauth-enroll") setMode("enroll");
    if (next === "reauth-disable") {
      const r = await api("/api/account/mfa/disable", { method: "POST" });
      if (!r.ok) return setError(r.error);
      setMode(null);
      done(t("action.saved"));
      router.refresh();
    }
    if (next === "reauth-regen") {
      const r = await api<{ recoveryCodes: string[] }>("/api/account/recovery-codes", { method: "POST" });
      if (!r.ok) return setError(r.error);
      setMode(null);
      setCodes(r.data.recoveryCodes);
    }
  };
  return (
    <div className="grid gap-6 lg:grid-cols-2">
      {error ? (
        <Alert tone="danger" live className="lg:col-span-2">
          {errText(error)}
        </Alert>
      ) : null}
      {ok ? (
        <Alert tone="success" live className="lg:col-span-2">
          {ok}
        </Alert>
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle>{t("acct.profile")}</CardTitle>
        </CardHeader>
        <CardBody className="space-y-3">
          <p className="text-sm">
            <span className="font-medium">{t("acct.identity")}: </span>
            {user.kind === "local" ? t("acct.identityLocal") : t("acct.identityEntra")}
          </p>
          {user.kind === "entra" ? (
            <a
              href="https://mysignins.microsoft.com/security-info"
              target="_blank"
              rel="noreferrer noopener"
              className="text-sm"
            >
              {t("acct.entraManage")}
            </a>
          ) : null}
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const r = await api("/api/account/profile", {
                body: { displayName: String(new FormData(e.currentTarget).get("name")) },
              });
              if (!r.ok) return setError(r.error);
              done(t("action.saved"));
              router.refresh();
            }}
          >
            <Field id="a-name" label={t("acct.displayName")}>
              <Input name="name" defaultValue={user.displayName} required maxLength={120} />
            </Field>
            <Button type="submit" variant="secondary">
              {t("action.save")}
            </Button>
          </form>
          <p className="text-sm text-muted-foreground">{user.email}</p>
        </CardBody>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{t("acct.preferences")}</CardTitle>
        </CardHeader>
        <CardBody>
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              const r = await api("/api/account/preferences", {
                body: { timezone: String(new FormData(e.currentTarget).get("tz")) },
              });
              if (!r.ok) return setError(r.error);
              done(t("action.saved"));
              router.refresh();
            }}
          >
            <Field id="a-tz" label={t("acct.timezone")}>
              <Select name="tz" defaultValue={user.timezone}>
                {zones.map((z) => (
                  <option key={z}>{z}</option>
                ))}
              </Select>
            </Field>
            <Button type="submit" variant="secondary">
              {t("action.save")}
            </Button>
          </form>
        </CardBody>
      </Card>
      {user.kind === "local" ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle>{t("acct.changePassword")}</CardTitle>
            </CardHeader>
            <CardBody>
              <form
                className="space-y-3"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const f = new FormData(form);
                  if (f.get("new") !== f.get("confirm"))
                    return setError({ code: "validation_failed", reason: "password_mismatch" });
                  const r = await api("/api/account/password", {
                    body: { currentPassword: f.get("current"), newPassword: f.get("new") },
                  });
                  if (!r.ok) return setError(r.error);
                  form.reset();
                  done(t("acct.passwordChanged"));
                }}
              >
                <Field id="pw-cur" label={t("acct.currentPassword")}>
                  <PasswordInput name="current" autoComplete="current-password" required />
                </Field>
                <Field id="pw-new" label={t("auth.newPassword")} hint={t("auth.passwordHint")}>
                  <PasswordInput name="new" autoComplete="new-password" required minLength={12} />
                </Field>
                <Field id="pw-confirm" label={t("auth.confirmPassword")}>
                  <PasswordInput name="confirm" autoComplete="new-password" required minLength={12} />
                </Field>
                <Button type="submit">{t("acct.changePassword")}</Button>
              </form>
            </CardBody>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("acct.mfa")}</CardTitle>
            </CardHeader>
            <CardBody className="space-y-3">
              <p className="text-sm">
                {user.mfaEnabledAt ? t("acct.mfaOn", { date: fmt.dt(user.mfaEnabledAt) }) : t("acct.mfaOff")}
              </p>
              {mfaMandatory ? <p className="text-xs text-muted-foreground">{t("acct.mfaRequired")}</p> : null}
              {codes ? <RecoveryCodes codes={codes} onDone={() => setCodes(null)} /> : null}
              {mode === "enroll" ? <EnrollForm returnTo="/account" /> : null}
              {mode?.startsWith("reauth") ? (
                <ReauthPanel
                  kind="local"
                  entraStepUpAvailable={entraStepUpAvailable}
                  returnTo="/account"
                  onDone={() => void afterReauth(mode)}
                />
              ) : null}
              {!mode && !codes ? (
                <div className="flex flex-wrap gap-2">
                  {!user.mfaEnabledAt ? (
                    <Button onClick={() => setMode("enroll")}>{t("acct.enroll")}</Button>
                  ) : (
                    <>
                      <Button
                        variant="secondary"
                        onClick={() => (reauthed ? setMode("enroll") : setMode("reauth-enroll"))}
                      >
                        {t("acct.reenroll")}
                      </Button>
                      <Button
                        variant="secondary"
                        onClick={() =>
                          reauthed ? void afterReauth("reauth-regen") : setMode("reauth-regen")
                        }
                      >
                        {t("acct.regen")}
                      </Button>
                      {!mfaMandatory ? (
                        <Button
                          variant="ghost"
                          className="text-danger"
                          onClick={() =>
                            reauthed ? void afterReauth("reauth-disable") : setMode("reauth-disable")
                          }
                        >
                          {t("acct.disable")}
                        </Button>
                      ) : null}
                    </>
                  )}
                </div>
              ) : null}
            </CardBody>
          </Card>
        </>
      ) : null}
      <Card>
        <CardHeader>
          <CardTitle>{t("acct.sessions")}</CardTitle>
        </CardHeader>
        <CardBody className="space-y-3">
          <p className="text-sm">{t("acct.otherSessions", { count: otherSessions })}</p>
          <Button
            variant="secondary"
            disabled={otherSessions === 0}
            onClick={async () => {
              const r = await api("/api/account/sessions", { method: "POST" });
              if (!r.ok) return setError(r.error);
              done(t("acct.revoked"));
              router.refresh();
            }}
          >
            {t("acct.revokeOthers")}
          </Button>
        </CardBody>
      </Card>
    </div>
  );
}
