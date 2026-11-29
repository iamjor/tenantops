import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { moduleProps } from "@/server/web/module";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { ModuleView, type TabConfig } from "@/components/inventory/module-view";
import { ActionButton } from "@/components/action-button";

export const metadata = { title: "SharePoint" };

const TABS: TabConfig[] = [
  {
    id: "sites",
    label: "sp.tabSites",
    // Basic site list from Microsoft Graph (Sites.Read.All); storage is optional detail.
    source: "sharepoint.sites",
    actions: "sites",
    note: "sp.metricsNote",
  },
  { id: "recycle", label: "sp.tabRecycle", source: "sharepoint.recycle_bin", actions: "recycle" },
  { id: "libraries", label: "sp.tabLibraries", source: "sharepoint.libraries" },
  { id: "usage", label: "sp.tabUsage", source: "sharepoint.site_usage", note: "sp.usageNote" },
  // Report rows without a usable site identifier, from the latest report snapshot only.
  {
    id: "usage-rows",
    label: "sp.tabUsageRows",
    source: "sharepoint.site_usage",
    view: "report_rows",
    note: "rows.note",
    noteTone: "warning",
  },
  // Operator-selected deep scans (Sites tab selection); never part of a refresh.
  {
    id: "libraries-graph",
    label: "sp.tabLibrariesGraph",
    source: "sharepoint.libraries_graph",
    note: "sp.librariesGraphNote",
  },
  { id: "versions", label: "sp.tabVersions", source: "sharepoint.file_versions", note: "sp.versionsNote" },
  {
    id: "recycle-beta",
    label: "sp.tabRecycleBeta",
    source: "sharepoint.recycle_bin_beta",
    note: "sp.recycleBetaNote",
    noteTone: "warning",
  },
];

export default async function Page({ params }: { params: Promise<{ ws: string }> }) {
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
    <>
      <PageHeader
        title={translate(locale, "sp.title")}
        intro={translate(locale, "sp.intro")}
        actions={
          access.capabilities.has("scans.run") ? (
            <ActionButton
              path={`/api/w/${ws}/refresh`}
              body={{ module: "sharepoint" }}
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
