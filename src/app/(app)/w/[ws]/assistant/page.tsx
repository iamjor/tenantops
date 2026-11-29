import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { listProviders } from "@/server/ai/settings";
import { effectiveSettings } from "@/server/workspace/service";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Alert } from "@/components/ui/alert";
import { Assistant } from "@/components/assistant/assistant";

export const metadata = { title: "Assistant" };

export default async function AssistantPage({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  if (!access.capabilities.has("ai.use"))
    return (
      <Alert tone="info" title={translate(locale, "state.forbidden")}>
        {translate(locale, "state.forbiddenHint")}
      </Alert>
    );
  const p = await listProviders(actor, ws);
  const s = effectiveSettings(access.workspace.settings);
  const policy = s.aiDataPolicy ?? { mode: "sanitized" };
  const policyText =
    policy.mode === "extended"
      ? translate(locale, "ai.policyExtended", {
          categories: (policy.includeCategories ?? [])
            .map((c) => translate(locale, `int.cat.${c}`))
            .join(", "),
        })
      : translate(locale, "ai.policySanitized");
  return (
    <>
      <PageHeader title={translate(locale, "ai.title")} intro={translate(locale, "ai.intro")} />
      <Assistant
        workspaceId={ws}
        providers={p.providers
          .filter((x) => x.enabled)
          .map((x) => ({ provider: x.provider, model: x.model }))}
        policyText={policyText}
        retentionDays={s.chatRetentionDays}
        canConfigure={access.capabilities.has("ai.settings")}
      />
    </>
  );
}
