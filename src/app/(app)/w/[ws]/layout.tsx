import { eq } from "drizzle-orm";
import { requireViewer, pageWorkspace } from "@/server/web/viewer";
import { Shell } from "@/server/web/shell";
import { db, schema } from "@/server/db/client";

export default async function WorkspaceLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ ws: string }>;
}) {
  const { ws } = await params;
  const actor = await requireViewer(`/w/${ws}`);
  const access = await pageWorkspace(actor, ws);
  if (actor.session.activeWorkspaceId !== ws)
    await db()
      .update(schema.sessions)
      .set({ activeWorkspaceId: ws })
      .where(eq(schema.sessions.id, actor.session.id));
  return (
    <Shell actor={actor} access={access}>
      {children}
    </Shell>
  );
}
