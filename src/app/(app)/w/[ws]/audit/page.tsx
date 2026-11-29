import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { AuditLog } from "@/components/audit/audit-log";

export const metadata = { title: "Audit log" };

export default async function AuditPage({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  if (!access.capabilities.has("audit.read"))
    return (
      <Alert tone="info" title={translate(locale, "state.forbidden")}>
        {translate(locale, "state.forbiddenHint")}
      </Alert>
    );
  return (
    <>
      <PageHeader title={translate(locale, "aud.title")} />
      <AuditLog workspaceId={ws} />
    </>
  );
}
