import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { JobsList } from "@/components/jobs/jobs-list";

export const metadata = { title: "Jobs" };

export default async function JobsPage({ params }: { params: Promise<{ ws: string }> }) {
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
      <PageHeader title={translate(locale, "jobs.title")} intro={translate(locale, "jobs.intro")} />
      <JobsList workspaceId={ws} />
    </>
  );
}
