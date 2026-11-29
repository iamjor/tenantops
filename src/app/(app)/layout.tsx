import { requireViewer } from "@/server/web/viewer";

export const dynamic = "force-dynamic";

export default async function AppGuard({ children }: { children: React.ReactNode }) {
  await requireViewer();
  return children;
}
