import { requireViewer, viewerWorkspaces } from "@/server/web/viewer";
import { Shell } from "@/server/web/shell";
import { workspaceAccess } from "@/server/rbac/access";

export default async function PlatformLayout({ children }: { children: React.ReactNode }) {
  const actor = await requireViewer();
  const workspaces = await viewerWorkspaces(actor);
  const ws = workspaces.find((w) => w.id === actor.session.activeWorkspaceId) ?? workspaces[0];
  const access = ws ? await workspaceAccess(actor, ws.id).catch(() => null) : null;
  return (
    <Shell actor={actor} access={access}>
      {children}
    </Shell>
  );
}
