"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, type ApiError } from "@/lib/api-client";
import { PasswordInput } from "./password-input";
import { MicrosoftSignInButton } from "./microsoft-button";

function safeNext(v: string | null): string {
  return v && v.startsWith("/") && !v.startsWith("//") ? v : "/";
}

export function LoginForm({ ssoConfigured }: { ssoConfigured: boolean }) {
  const { t } = useI18n();
  const errText = useErrorText();
  const router = useRouter();
  const sp = useSearchParams();
  const [error, setError] = React.useState<ApiError | null>(null);
  const [busy, setBusy] = React.useState(false);
  const sso = sp.get("sso");
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    setBusy(true);
    setError(null);
    const r = await api<{ state: string }>("/api/auth/login", {
      body: { email: f.get("email"), password: f.get("password") },
    });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    const next = safeNext(sp.get("next"));
    router.push(
      r.data.state === "pending_mfa"
        ? `/login/mfa?next=${encodeURIComponent(next)}`
        : r.data.state === "mfa_enrollment"
          ? "/login/mfa-setup"
          : next,
    );
    router.refresh();
  };
  const localForm = (
    <form onSubmit={submit} className="space-y-4" noValidate aria-label={t("auth.localAccount")}>
      <Field id="email" label={t("auth.email")}>
        <Input name="email" type="email" autoComplete="username" required inputMode="email" maxLength={254} />
      </Field>
      <Field id="password" label={t("auth.password")}>
        <PasswordInput name="password" autoComplete="current-password" required maxLength={256} />
      </Field>
      {error ? (
        <Alert tone="danger" live>
          {errText(error)}
        </Alert>
      ) : null}
      <Button
        type="submit"
        variant={ssoConfigured ? "secondary" : "primary"}
        className="w-full"
        disabled={busy}
      >
        {busy ? t("auth.signingIn") : t("auth.signIn")}
      </Button>
      <p className="text-sm">
        <Link href="/forgot-password">{t("auth.forgot")}</Link>
      </p>
    </form>
  );
  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <h1 className="text-xl font-semibold">{t("auth.signInTitle")}</h1>
        <p className="text-sm text-muted-foreground">
          {ssoConfigured ? t("auth.signInIntroSso") : t("auth.signInIntro")}
        </p>
      </div>
      {sp.get("expired") ? <Alert tone="info">{t("state.sessionExpired")}</Alert> : null}
      {sp.get("reset") ? <Alert tone="success">{t("auth.resetDone")}</Alert> : null}
      {sp.get("activated") ? <Alert tone="success">{t("auth.acceptDone")}</Alert> : null}
      {sso ? (
        <Alert tone="danger" live>
          {sso === "not_provisioned" || sso === "guest_not_invited" || sso === "disabled"
            ? t("auth.ssoNotAuthorized")
            : sso === "unavailable"
              ? t("auth.ssoNotConfigured")
              : t("auth.ssoFailed")}
        </Alert>
      ) : null}
      {ssoConfigured ? (
        <>
          <div className="space-y-2">
            <MicrosoftSignInButton
              href={`/api/auth/entra/start?purpose=login&returnTo=${encodeURIComponent(safeNext(sp.get("next")))}`}
              label={t("auth.signInMicrosoft")}
            />
            <p className="text-xs text-muted-foreground">{t("auth.workOrSchool")}</p>
          </div>
          <div
            className="flex items-center gap-3 text-xs text-muted-foreground"
            role="separator"
            aria-label={t("auth.localDivider")}
          >
            <span aria-hidden className="h-px flex-1 bg-border" />
            <span aria-hidden>{t("auth.localDivider")}</span>
            <span aria-hidden className="h-px flex-1 bg-border" />
          </div>
          {localForm}
        </>
      ) : (
        <>
          {localForm}
          <p className="border-t border-border pt-4 text-xs text-muted-foreground">
            {t("auth.ssoNotConfigured")}
          </p>
        </>
      )}
    </div>
  );
}

export function MfaForm() {
  const { t } = useI18n();
  const errText = useErrorText();
  const router = useRouter();
  const sp = useSearchParams();
  const [recovery, setRecovery] = React.useState(false);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [busy, setBusy] = React.useState(false);
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const v = String(new FormData(e.currentTarget).get("code") ?? "");
    setBusy(true);
    const r = await api("/api/auth/mfa", { body: recovery ? { recoveryCode: v } : { code: v } });
    setBusy(false);
    if (!r.ok) return setError(r.error.reason === "invalid_code" ? { ...r.error } : r.error);
    router.push(safeNext(sp.get("next")));
    router.refresh();
  };
  return (
    <div className="space-y-5">
      <h1 className="text-xl font-semibold">{t("auth.mfaTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("auth.mfaIntro")}</p>
      <form onSubmit={submit} className="space-y-4">
        <Field id="code" label={recovery ? t("auth.recoveryCode") : t("auth.code")}>
          {recovery ? (
            <Input key="r" name="code" autoComplete="off" required maxLength={20} />
          ) : (
            <Input
              key="c"
              name="code"
              inputMode="numeric"
              pattern="[0-9 ]*"
              autoComplete="one-time-code"
              required
              maxLength={8}
            />
          )}
        </Field>
        {error ? (
          <Alert tone="danger" live>
            {error.reason === "invalid_code" ? t("auth.invalidCode") : errText(error)}
          </Alert>
        ) : null}
        <Button type="submit" className="w-full" disabled={busy}>
          {t("auth.verify")}
        </Button>
      </form>
      <Button variant="link" className="px-0" onClick={() => setRecovery((r) => !r)}>
        {recovery ? t("auth.useCode") : t("auth.useRecovery")}
      </Button>
    </div>
  );
}

export function RecoveryCodes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = React.useState(false);
  return (
    <div className="space-y-4">
      <h2 className="text-lg font-semibold">{t("auth.recoveryTitle")}</h2>
      <Alert tone="warning">{t("auth.recoveryHint")}</Alert>
      <ul
        className="grid grid-cols-2 gap-2 rounded-md border border-border bg-surface-muted p-3 font-mono text-sm"
        aria-label={t("auth.recoveryTitle")}
      >
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          onClick={async () => {
            await navigator.clipboard.writeText(codes.join("\n"));
            setCopied(true);
          }}
        >
          {copied ? t("action.copied") : t("action.copy")}
        </Button>
        <Button onClick={onDone}>{t("auth.recoveryDone")}</Button>
      </div>
    </div>
  );
}

export function EnrollForm({ returnTo = "/" }: { returnTo?: string }) {
  const { t } = useI18n();
  const errText = useErrorText();
  const router = useRouter();
  const [data, setData] = React.useState<{ qr: string; secret: string } | null>(null);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [codes, setCodes] = React.useState<string[] | null>(null);
  const [busy, setBusy] = React.useState(false);
  React.useEffect(() => {
    void api<{ qr: string; secret: string }>("/api/auth/mfa/enroll", { method: "POST" }).then((r) =>
      r.ok ? setData(r.data) : setError(r.error),
    );
  }, []);
  if (codes)
    return (
      <RecoveryCodes
        codes={codes}
        onDone={() => {
          router.push(returnTo);
          router.refresh();
        }}
      />
    );
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setBusy(true);
    const r = await api<{ recoveryCodes: string[] }>("/api/auth/mfa/confirm", {
      body: { code: String(new FormData(e.currentTarget).get("code") ?? "") },
    });
    setBusy(false);
    if (!r.ok) return setError(r.error);
    setCodes(r.data.recoveryCodes);
  };
  return (
    <div className="space-y-4">
      <h1 className="text-xl font-semibold">{t("auth.enrollTitle")}</h1>
      <p className="text-sm text-muted-foreground">{t("auth.enrollIntro")}</p>
      {data ? (
        <div className="flex flex-col items-center gap-3">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={data.qr}
            alt={t("auth.qrAlt")}
            width={200}
            height={200}
            className="rounded bg-white p-2"
          />
          <p className="text-xs text-muted-foreground">{t("auth.enrollManual")}</p>
          <code className="break-all rounded bg-surface-muted px-2 py-1 text-sm">
            {data.secret.match(/.{1,4}/g)?.join(" ")}
          </code>
        </div>
      ) : null}
      <form onSubmit={submit} className="space-y-4">
        <Field id="code" label={t("auth.code")}>
          <Input name="code" inputMode="numeric" autoComplete="one-time-code" required maxLength={8} />
        </Field>
        {error ? (
          <Alert tone="danger" live>
            {error.reason === "invalid_code" ? t("auth.invalidCode") : errText(error)}
          </Alert>
        ) : null}
        <Button type="submit" className="w-full" disabled={busy || !data}>
          {t("auth.enrollConfirm")}
        </Button>
      </form>
    </div>
  );
}

export function ForgotForm({ emailAvailable }: { emailAvailable: boolean }) {
  const { t } = useI18n();
  const errText = useErrorText();
  const [sent, setSent] = React.useState<null | boolean>(null);
  const [error, setError] = React.useState<ApiError | null>(null);
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const r = await api<{ emailAvailable: boolean }>("/api/auth/forgot", {
      body: { email: String(new FormData(e.currentTarget).get("email") ?? "") },
    });
    if (!r.ok) return setError(r.error);
    setSent(r.data.emailAvailable);
  };
  return (
    <div className="space-y-5">
      <h1 className="text-xl font-semibold">{t("auth.forgotTitle")}</h1>
      {!emailAvailable ? (
        <Alert tone="info" title={t("auth.forgotEmailUnavailable")}>
          {t("auth.forgotOperator")}
        </Alert>
      ) : sent ? (
        <Alert tone="success" live>
          {t("auth.forgotSent")}
        </Alert>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <p className="text-sm text-muted-foreground">{t("auth.forgotIntro")}</p>
          <Field id="email" label={t("auth.email")}>
            <Input name="email" type="email" autoComplete="username" required />
          </Field>
          {error ? (
            <Alert tone="danger" live>
              {errText(error)}
            </Alert>
          ) : null}
          <Button type="submit" className="w-full">
            {t("auth.forgotSubmit")}
          </Button>
        </form>
      )}
      <Link href="/login" className="text-sm">
        {t("auth.backToSignIn")}
      </Link>
    </div>
  );
}

export function SetPasswordForm({ mode }: { mode: "reset" | "setup" | "invite" }) {
  const { t } = useI18n();
  const errText = useErrorText();
  const router = useRouter();
  const sp = useSearchParams();
  const token = sp.get("token") ?? "";
  const [error, setError] = React.useState<string | null>(null);
  const [busy, setBusy] = React.useState(false);
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (f.get("password") !== f.get("confirm")) return setError(t("auth.passwordMismatch"));
    setBusy(true);
    const r = await api(mode === "invite" ? "/api/auth/invite/accept" : "/api/auth/reset", {
      body: { token, password: f.get("password") },
    });
    setBusy(false);
    if (!r.ok)
      return setError(r.error.reason === "invalid_token" ? t("auth.invalidToken") : errText(r.error));
    router.push(mode === "invite" ? "/login?activated=1" : "/login?reset=1");
  };
  if (!token) return <Alert tone="danger">{t("auth.invalidToken")}</Alert>;
  return (
    <div className="space-y-5">
      <h1 className="text-xl font-semibold">
        {mode === "invite"
          ? t("auth.acceptTitle")
          : mode === "setup"
            ? t("auth.setupTitle")
            : t("auth.resetTitle")}
      </h1>
      <form onSubmit={submit} className="space-y-4">
        <Field id="password" label={t("auth.newPassword")} hint={t("auth.passwordHint")}>
          <PasswordInput
            name="password"
            autoComplete="new-password"
            required
            minLength={12}
            maxLength={256}
          />
        </Field>
        <Field id="confirm" label={t("auth.confirmPassword")}>
          <PasswordInput name="confirm" autoComplete="new-password" required minLength={12} maxLength={256} />
        </Field>
        {error ? (
          <Alert tone="danger" live>
            {error}
          </Alert>
        ) : null}
        <Button type="submit" className="w-full" disabled={busy}>
          {mode === "invite" ? t("auth.acceptSubmit") : t("auth.resetSubmit")}
        </Button>
      </form>
    </div>
  );
}
