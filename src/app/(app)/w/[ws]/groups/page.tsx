import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { moduleProps } from "@/server/web/module";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { ModuleView, type TabConfig } from "@/components/inventory/module-view";
import { ActionButton } from "@/components/action-button";

export const metadata = { title: "Groups and Teams" };

const TABS: TabConfig[] = [
  { id: "groups", label: "src.groups.groups", source: "groups.groups", actions: "groups" },
  { id: "teams", label: "src.groups.teams_activity", source: "groups.teams_activity", note: "grp.teamsNote" },
  {
    id: "teams-rows",
    label: "grp.tabTeamsRows",
    source: "groups.teams_activity",
    view: "report_rows",
    note: "rows.note",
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
        title={translate(locale, "grp.title")}
        intro={translate(locale, "grp.intro")}
        actions={
          access.capabilities.has("scans.run") ? (
            <ActionButton
              path={`/api/w/${ws}/refresh`}
              body={{ module: "groups" }}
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
