import { notFound } from "next/navigation";
import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { getPreview, OPERATION_KINDS, type OperationKind } from "@/server/operations/previews";
import { hasRecentStrongReauth } from "@/server/auth/sessions";
import { config } from "@/server/config";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { OperationReview } from "@/components/ops/operation-review";

export const metadata = { title: "Operation review" };

export default async function OperationPage({
  params,
  searchParams,
}: {
  params: Promise<{ ws: string; id: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { ws, id } = await params;
  const sp = await searchParams;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  const data = await getPreview(actor, ws, id).catch(() => null);
  if (!data) notFound();
  const kind = OPERATION_KINDS[data.preview.kind as OperationKind];
  const c = config();
  return (
    <>
      <PageHeader title={translate(locale, "ops.title")} />
      {sp.reauth === "weak" ? (
        <Alert tone="warning" className="mb-4">
          {translate(locale, "auth.reauthFailed")}
        </Alert>
      ) : null}
      <OperationReview
        workspaceId={ws}
        data={JSON.parse(JSON.stringify(data))}
        canApprove={Boolean(kind && access.capabilities.has(kind.capability))}
        recentReauth={hasRecentStrongReauth(actor.session)}
        identityKind={actor.user.kind}
        entraStepUpAvailable={Boolean(c.ENTRA_SSO_REQUIRED_ACRS || c.ENTRA_SSO_TRUST_AMR_MFA)}
      />
    </>
  );
}
