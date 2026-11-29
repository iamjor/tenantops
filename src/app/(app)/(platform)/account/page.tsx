import { requireViewer, viewerPrefs } from "@/server/web/viewer";
import { otherActiveSessionCount } from "@/server/auth/service";
import { hasRecentStrongReauth } from "@/server/auth/sessions";
import { config } from "@/server/config";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { AccountPanel } from "@/components/account/account";

export const metadata = { title: "Account" };

export default async function AccountPage({ searchParams }: { searchParams: Promise<{ mfa?: string }> }) {
  const actor = await requireViewer("/account");
  const sp = await searchParams;
  const { locale, timezone } = await viewerPrefs();
  const c = config();
  return (
    <>
      <PageHeader title={translate(locale, "acct.title")} />
      {sp.mfa === "required" ? (
        <Alert tone="warning" className="mb-4">
          {translate(locale, "err.mfa_enrollment_required")}
        </Alert>
      ) : null}
      <AccountPanel
        user={{
          displayName: actor.user.displayName,
          email: actor.user.email,
          kind: actor.user.kind,
          role: actor.user.role,
          mfaEnabledAt: actor.user.mfaEnabledAt?.toISOString() ?? null,
          mfaRequired: actor.user.mfaRequired,
          timezone,
        }}
        zones={Intl.supportedValuesOf("timeZone")}
        otherSessions={await otherActiveSessionCount(actor.user, actor.session.id)}
        recentReauth={hasRecentStrongReauth(actor.session)}
        entraStepUpAvailable={Boolean(c.ENTRA_SSO_REQUIRED_ACRS || c.ENTRA_SSO_TRUST_AMR_MFA)}
      />
    </>
  );
}
