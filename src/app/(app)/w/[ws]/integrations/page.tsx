import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { hasRecentStrongReauth } from "@/server/auth/sessions";
import { config } from "@/server/config";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Integrations } from "@/components/integrations/integrations";

export const metadata = { title: "AI and MCP" };

export default async function IntegrationsPage({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  const c = config();
  return (
    <>
      <PageHeader title={translate(locale, "int.title")} />
      <Integrations
        workspaceId={ws}
        canAi={access.capabilities.has("ai.settings")}
        canMcp={access.capabilities.has("mcp.admin")}
        recentReauth={hasRecentStrongReauth(actor.session)}
        identityKind={actor.user.kind}
        entraStepUpAvailable={Boolean(c.ENTRA_SSO_REQUIRED_ACRS || c.ENTRA_SSO_TRUST_AMR_MFA)}
      />
    </>
  );
}
