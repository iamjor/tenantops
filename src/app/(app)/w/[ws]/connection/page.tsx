import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { hasRecentStrongReauth } from "@/server/auth/sessions";
import { config } from "@/server/config";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { ConnectionView } from "@/components/connection/connection";

export const metadata = { title: "Connection" };

export default async function ConnectionPage({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  if (!access.capabilities.has("tenant.read"))
    return (
      <Alert tone="info" title={translate(locale, "state.forbidden")}>
        {translate(locale, "state.forbiddenHint")}
      </Alert>
    );
  const c = config();
  return (
    <>
      <PageHeader title={translate(locale, "conn.title")} intro={translate(locale, "conn.intro")} />
      <ConnectionView
        workspaceId={ws}
        mode={access.workspace.mode}
        canManage={access.capabilities.has("connector.manage") && actor.user.role === "admin"}
        canScan={access.capabilities.has("scans.run")}
        recentReauth={hasRecentStrongReauth(actor.session)}
        identityKind={actor.user.kind}
        entraStepUpAvailable={Boolean(c.ENTRA_SSO_REQUIRED_ACRS || c.ENTRA_SSO_TRUST_AMR_MFA)}
      />
    </>
  );
}
