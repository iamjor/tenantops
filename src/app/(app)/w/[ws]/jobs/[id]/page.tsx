import { notFound } from "next/navigation";
import { requireViewer, pageWorkspace } from "@/server/web/viewer";
import { getJobDetail } from "@/server/jobs/queue";
import { hasRecentStrongReauth } from "@/server/auth/sessions";
import { config } from "@/server/config";
import { JobDetail } from "@/components/jobs/job-detail";

export const metadata = { title: "Job" };

export default async function JobPage({ params }: { params: Promise<{ ws: string; id: string }> }) {
  const { ws, id } = await params;
  const actor = await requireViewer();
  await pageWorkspace(actor, ws);
  const d = await getJobDetail(actor, ws, id).catch(() => null);
  if (!d) notFound();
  const c = config();
  return (
    <JobDetail
      workspaceId={ws}
      initial={JSON.parse(JSON.stringify(d))}
      recentReauth={hasRecentStrongReauth(actor.session)}
      identityKind={actor.user.kind}
      entraStepUpAvailable={Boolean(c.ENTRA_SSO_REQUIRED_ACRS || c.ENTRA_SSO_TRUST_AMR_MFA)}
    />
  );
}
