import { redirect } from "next/navigation";
import { requireViewer, viewerWorkspaces, viewerPrefs } from "@/server/web/viewer";
import { Shell } from "@/server/web/shell";
import { Alert } from "@/components/ui/alert";
import { translate } from "@/lib/i18n";

export default async function Home() {
  const actor = await requireViewer("/");
  const workspaces = await viewerWorkspaces(actor);
  const preferred = workspaces.find((w) => w.id === actor.session.activeWorkspaceId) ?? workspaces[0];
  if (preferred) redirect(`/w/${preferred.id}`);
  const p = await viewerPrefs();
  return (
    <Shell actor={actor} access={null}>
      <Alert tone="info">{translate(p.locale, "misc.noWorkspace")}</Alert>
    </Shell>
  );
}
