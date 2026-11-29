import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { listMembers } from "@/server/workspace/service";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { TaskManager } from "@/components/tasks/task-manager";

export const metadata = { title: "Tasks" };

export default async function TasksPage({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  if (!access.capabilities.has("tasks.manage"))
    return (
      <Alert tone="info" title={translate(locale, "state.forbidden")}>
        {translate(locale, "state.forbiddenHint")}
      </Alert>
    );
  const members = (await listMembers(actor, ws))
    .filter((m) => m.status === "active")
    .map((m) => ({ userId: m.userId, displayName: m.displayName }));
  if (!members.some((m) => m.userId === actor.user.id))
    members.unshift({ userId: actor.user.id, displayName: actor.user.displayName });
  return (
    <>
      <PageHeader title={translate(locale, "tasks.title")} intro={translate(locale, "tasks.intro")} />
      <TaskManager workspaceId={ws} me={actor.user.id} members={members} />
    </>
  );
}
