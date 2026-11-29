import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { moduleProps } from "@/server/web/module";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { ModuleView, type TabConfig } from "@/components/inventory/module-view";
import { ActionButton } from "@/components/action-button";

export const metadata = { title: "Identity security" };

const TABS: TabConfig[] = [
  { id: "reg", label: "src.entra.registration", source: "entra.registration" },
  { id: "ca", label: "src.entra.conditional_access", source: "entra.conditional_access" },
  {
    id: "signins",
    label: "src.entra.signin_failures",
    source: "entra.signin_failures",
    note: "idsec.retention",
  },
  { id: "risk", label: "src.entra.risky_users", source: "entra.risky_users", note: "idsec.p2" },
  { id: "roles", label: "src.entra.privileged_roles", source: "entra.privileged_roles" },
];

export default async function Page({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  if (!access.capabilities.has("tenant.read") || !access.capabilities.has("tenant.security.read"))
    return (
      <Alert tone="info" title={translate(locale, "state.forbidden")}>
        {translate(locale, "state.forbiddenHint")}
      </Alert>
    );
  const props = await moduleProps(actor, access);
  return (
    <>
      <PageHeader
        title={translate(locale, "idsec.title")}
        intro={translate(locale, "idsec.intro")}
        actions={
          access.capabilities.has("scans.run") ? (
            <ActionButton
              path={`/api/w/${ws}/refresh`}
              body={{ module: "entra" }}
              label="action.refresh"
              workspaceId={ws}
            />
          ) : null
        }
      />

      <ModuleView {...props} tabs={TABS} />
    </>
  );
}
