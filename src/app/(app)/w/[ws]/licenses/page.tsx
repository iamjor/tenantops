import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { moduleProps } from "@/server/web/module";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { ModuleView, type TabConfig } from "@/components/inventory/module-view";
import { ActionButton } from "@/components/action-button";
import { EntitlementRegister } from "@/components/licenses/entitlement-register";

export const metadata = { title: "Licenses" };

const TABS: TabConfig[] = [
  { id: "skus", label: "lic.subscriptions", source: "m365.subscribed_skus", note: "lic.noBilling" },
  {
    id: "reclaim",
    label: "lic.reclaim",
    source: "m365.users",
    fixedFilters: { inactivityState: "inactive", userType: "Member" },
    actions: "users",
  },
  {
    id: "activations",
    label: "lic.activations",
    source: "m365.office_activations",
    note: "lic.platformNote",
  },
];

export default async function LicensesPage({ params }: { params: Promise<{ ws: string }> }) {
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
  const props = await moduleProps(actor, access);
  return (
    <div className="space-y-6">
      <PageHeader
        title={translate(locale, "lic.title")}
        intro={translate(locale, "lic.intro")}
        actions={
          access.capabilities.has("scans.run") ? (
            <ActionButton
              path={`/api/w/${ws}/refresh`}
              body={{ module: "licensing" }}
              label="action.refresh"
              workspaceId={ws}
            />
          ) : null
        }
      />
      <ModuleView {...props} tabs={TABS} />
      <EntitlementRegister workspaceId={ws} canManage={access.capabilities.has("entitlements.manage")} />
    </div>
  );
}
