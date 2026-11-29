import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { hasRecentStrongReauth } from "@/server/auth/sessions";
import { config } from "@/server/config";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { AutomationCenter } from "@/components/automations/automation-center";

export const metadata = { title: "Automations" };

export default async function AutomationsPage({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  const canRun = access.capabilities.has("automations.run");
  if (!canRun && !access.isAdmin)
    return (
      <Alert tone="info" title={translate(locale, "state.forbidden")}>
        {translate(locale, "state.forbiddenHint")}
      </Alert>
    );
  const c = config();
  return (
    <>
      <PageHeader title={translate(locale, "auto.title")} intro={translate(locale, "auto.intro")} />
      <AutomationCenter
        workspaceId={ws}
        recentReauth={hasRecentStrongReauth(actor.session)}
        identityKind={actor.user.kind}
        entraStepUpAvailable={Boolean(c.ENTRA_SSO_REQUIRED_ACRS || c.ENTRA_SSO_TRUST_AMR_MFA)}
      />
    </>
  );
}
