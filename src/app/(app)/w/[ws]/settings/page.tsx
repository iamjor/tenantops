import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { effectiveSettings } from "@/server/workspace/service";
import { hasRecentStrongReauth } from "@/server/auth/sessions";
import { CAPABILITIES } from "@/server/rbac/capabilities";
import { config } from "@/server/config";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { WorkspaceSettings } from "@/components/settings/workspace-settings";

export const metadata = { title: "Workspace settings" };

export default async function SettingsPage({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  if (actor.user.role !== "admin")
    return (
      <Alert tone="info" title={translate(locale, "state.forbidden")}>
        {translate(locale, "state.forbiddenHint")}
      </Alert>
    );
  const s = effectiveSettings(access.workspace.settings);
  const c = config();
  const zones = Intl.supportedValuesOf("timeZone");
  return (
    <>
      <PageHeader title={translate(locale, "ws.title")} intro={access.workspace.name} />
      <WorkspaceSettings
        workspaceId={ws}
        settings={JSON.parse(JSON.stringify(s))}
        version={access.workspace.version}
        capabilities={[...CAPABILITIES]}
        zones={zones}
        recentReauth={hasRecentStrongReauth(actor.session)}
        identityKind={actor.user.kind}
        entraStepUpAvailable={Boolean(c.ENTRA_SSO_REQUIRED_ACRS || c.ENTRA_SSO_TRUST_AMR_MFA)}
      />
    </>
  );
}
