import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { FindingsList } from "@/components/findings/findings-list";

export const metadata = { title: "Findings" };

export default async function FindingsPage({ params }: { params: Promise<{ ws: string }> }) {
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
  return (
    <>
      <PageHeader title={translate(locale, "findings.title")} intro={translate(locale, "findings.intro")} />
      <FindingsList workspaceId={ws} canTask={access.capabilities.has("tasks.manage")} />
    </>
  );
}
