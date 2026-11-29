import { requireViewer, viewerPrefs } from "@/server/web/viewer";
import { listAccessibleWorkspaces } from "@/server/rbac/access";
import { hasRecentStrongReauth } from "@/server/auth/sessions";
import { CAPABILITIES } from "@/server/rbac/capabilities";
import { getBranding } from "@/server/branding/service";
import { getPublishedBranding } from "@/server/branding/assets";
import { config } from "@/server/config";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { AdminPanel } from "@/components/admin/admin";

export const metadata = { title: "Administration" };

export default async function AdminPage() {
  const actor = await requireViewer("/admin");
  const { locale } = await viewerPrefs();
  if (actor.user.role !== "admin")
    return (
      <Alert tone="info" title={translate(locale, "state.forbidden")}>
        {translate(locale, "state.forbiddenHint")}
      </Alert>
    );
  const ws = await listAccessibleWorkspaces(actor);
  const c = config();
  return (
    <>
      <PageHeader title={translate(locale, "adm.title")} />
      <AdminPanel
        me={actor.user.id}
        workspaces={ws.map((w) => ({ id: w.id, name: w.name, mode: w.mode }))}
        capabilities={[...CAPABILITIES]}
        branding={await getBranding()}
        brandAssets={await getPublishedBranding()}
        recentReauth={hasRecentStrongReauth(actor.session)}
        identityKind={actor.user.kind}
        entraStepUpAvailable={Boolean(c.ENTRA_SSO_REQUIRED_ACRS || c.ENTRA_SSO_TRUST_AMR_MFA)}
      />
    </>
  );
}
