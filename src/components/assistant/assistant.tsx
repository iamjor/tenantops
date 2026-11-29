"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import Link from "next/link";
import {
  BookOpen,
  Bookmark,
  Bot,
  Brain,
  Eye,
  Plus,
  Send,
  Settings,
  Square,
  Trash2,
  Wrench,
} from "lucide-react";
import { MemoryPanel, RememberDialog, useMemory } from "./memory-panel";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Select, Textarea } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, type ApiError } from "@/lib/api-client";
import { cn } from "@/lib/utils";

type Msg = {
  id: string;
  role: "user" | "assistant";
  content: string;
  provider?: string | null;
  model?: string | null;
  toolAudit?: Array<{ tool: string; ok: boolean; error?: string }> | null;
  usage?: {
    cost?: { estimate: number; currency?: string; rateSourceDate?: string } | null;
    costKnown?: boolean;
    run?: { status: string; reason: string | null; toolCalls: number };
  } | null;
  memoryIds?: string[];
};
type RunView = {
  maxSteps: number;
  step: number;
  tools: string[];
  memoryCount: number;
  costKnown: boolean;
  status: string | null;
  reason: string | null;
};
type Chat = { id: string; title: string };

export function Assistant({
  workspaceId,
  providers,
  policyText,
  retentionDays,
  canConfigure = false,
}: {
  workspaceId: string;
  providers: Array<{ provider: string; model: string | null }>;
  policyText: string;
  retentionDays: number;
  /** The viewer may configure providers (ai.settings). */
  canConfigure?: boolean;
}) {
  const { t } = useI18n();
  const errText = useErrorText();
  const [chats, setChats] = React.useState<Chat[]>([]);
  const [active, setActive] = React.useState<string | null>(null);
  const [messages, setMessages] = React.useState<Msg[]>([]);
  const [provider, setProvider] = React.useState(providers[0]?.provider ?? "");
  const [text, setText] = React.useState("");
  const [streaming, setStreaming] = React.useState(false);
  const [error, setError] = React.useState<ApiError | string | null>(null);
  const [preview, setPreview] = React.useState<unknown>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const { state: memory, reload: reloadMemory } = useMemory(workspaceId);
  const [memoryOpen, setMemoryOpen] = React.useState(false);
  const [remember, setRemember] = React.useState<string | null>(null);
  const [run, setRun] = React.useState<RunView | null>(null);
  const loadChats = React.useCallback(async () => {
    const r = await api<{ items: Chat[] }>(`/api/w/${workspaceId}/ai/chats`);
    if (r.ok) setChats(r.data.items);
  }, [workspaceId]);
  useLoad(loadChats);
  const open = async (id: string) => {
    setActive(id);
    const r = await api<{ messages: Msg[] }>(`/api/w/${workspaceId}/ai/chats/${id}`);
    if (r.ok) setMessages(r.data.messages);
  };
  const newChat = async () => {
    const r = await api<{ id: string }>(`/api/w/${workspaceId}/ai/chats`, { method: "POST" });
    if (!r.ok) return setError(r.error);
    await loadChats();
    setActive(r.data.id);
    setMessages([]);
    return r.data.id;
  };
  const send = async (e: React.FormEvent) => {
    e.preventDefault();
    const content = text.trim();
    if (!content || streaming) return;
    const chatId = active ?? (await newChat());
    if (!chatId) return;
    setText("");
    setError(null);
    setMessages((m) => [
      ...m,
      { id: `u${Date.now()}`, role: "user", content },
      { id: "streaming", role: "assistant", content: "", toolAudit: [] },
    ]);
    setStreaming(true);
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await fetch(`/api/w/${workspaceId}/ai/chats/${chatId}/messages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: content, provider }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        const j = await res.json().catch(() => null);
        setError((j as { error?: ApiError } | null)?.error ?? { code: "internal", reason: "internal" });
      } else {
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const line = buf.slice(0, i).replace(/^data: /, "");
            buf = buf.slice(i + 2);
            const ev = JSON.parse(line) as {
              type: string;
              delta?: string;
              name?: string;
              ok?: boolean;
              reason?: string;
              status?: string;
              index?: number;
              maxSteps?: number;
              tools?: string[];
              memoryCount?: number;
              limits?: { costKnown: boolean };
            };
            if (ev.type === "plan")
              setRun({
                maxSteps: ev.maxSteps ?? 0,
                step: 0,
                tools: ev.tools ?? [],
                memoryCount: ev.memoryCount ?? 0,
                costKnown: Boolean(ev.limits?.costKnown),
                status: null,
                reason: null,
              });
            if (ev.type === "step") setRun((r) => (r ? { ...r, step: ev.index ?? r.step } : r));
            if (ev.type === "limit") setRun((r) => (r ? { ...r, reason: ev.reason ?? null } : r));
            if (ev.type === "done")
              setRun((r) => (r ? { ...r, status: ev.status ?? null, reason: ev.reason ?? null } : r));
            if (ev.type === "text")
              setMessages((m) =>
                m.map((x) => (x.id === "streaming" ? { ...x, content: x.content + ev.delta } : x)),
              );
            if (ev.type === "tool")
              setMessages((m) =>
                m.map((x) =>
                  x.id === "streaming"
                    ? { ...x, toolAudit: [...(x.toolAudit ?? []), { tool: ev.name!, ok: Boolean(ev.ok) }] }
                    : x,
                ),
              );
            if (ev.type === "error")
              setError(
                ev.reason === "cancelled"
                  ? t("ai.cancelled")
                  : ev.reason?.startsWith("provider_")
                    ? t(`ai.error.${ev.reason}` as never)
                    : { code: "internal", reason: ev.reason ?? "internal" },
              );
          }
        }
      }
    } catch {
      setError(t("ai.cancelled"));
    }
    setStreaming(false);
    abortRef.current = null;
    await open(chatId);
    void loadChats();
    void reloadMemory();
  };
  if (!providers.length)
    return <AssistantUnconfigured workspaceId={workspaceId} canConfigure={canConfigure} />;
  const suggestions = [t("ai.suggest.findings"), t("ai.suggest.licenses"), t("ai.suggest.jobs")];
  return (
    <div className="grid gap-4 lg:grid-cols-[16rem_1fr]">
      <aside className="min-w-0 space-y-2" aria-label={t("ai.chats")}>
        <Button variant="secondary" className="w-full" onClick={() => void newChat()}>
          <Plus aria-hidden />
          {t("ai.newChat")}
        </Button>
        <ul className="space-y-1">
          {chats.map((c) => (
            <li key={c.id} className="flex items-center gap-1">
              <button
                onClick={() => void open(c.id)}
                className={cn(
                  "min-w-0 flex-1 truncate rounded px-2 py-1.5 text-left text-sm hover:bg-surface-muted",
                  active === c.id && "bg-accent font-medium",
                )}
                aria-current={active === c.id ? "true" : undefined}
              >
                {c.title}
              </button>
              <Button
                variant="ghost"
                size="iconSm"
                aria-label={`${t("ai.deleteChat")}: ${c.title}`}
                onClick={async () => {
                  await api(`/api/w/${workspaceId}/ai/chats/${c.id}`, { method: "DELETE" });
                  if (active === c.id) {
                    setActive(null);
                    setMessages([]);
                  }
                  void loadChats();
                }}
              >
                <Trash2 aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">{t("ai.retention", { days: retentionDays })}</p>
      </aside>
      <section
        className="flex min-h-[calc(100dvh-16rem)] flex-col rounded-lg border border-border bg-surface shadow-card"
        aria-label={t("ai.title")}
      >
        <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs text-muted-foreground">
          <span className="flex-1">{policyText}</span>
          <Button variant="ghost" size="sm" onClick={() => setMemoryOpen(true)}>
            <Brain aria-hidden />
            {memory?.settings.enabled ? t("mem.buttonOn") : t("mem.buttonOff")}
            {memory?.items.some((i) => i.status === "proposed") ? (
              <Badge tone="warning">
                {t("mem.proposedCount", {
                  count: memory.items.filter((i) => i.status === "proposed").length,
                })}
              </Badge>
            ) : null}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={async () => {
              const r = await api(`/api/w/${workspaceId}/ai/context`);
              setPreview(r.ok ? r.data : null);
            }}
          >
            <Eye aria-hidden />
            {t("ai.contextPreview")}
          </Button>
        </div>
        {messages.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
            <span className="grid size-12 place-items-center rounded-full bg-accent text-accent-foreground">
              <Bot className="size-6" aria-hidden />
            </span>
            <div className="max-w-md space-y-1">
              <p className="text-base font-semibold">{t("ai.welcomeTitle")}</p>
              <p className="text-sm text-muted-foreground">{t("ai.intro")}</p>
            </div>
            <ul className="flex max-w-xl flex-wrap justify-center gap-2" aria-label={t("ai.suggestions")}>
              {suggestions.map((sug) => (
                <li key={sug}>
                  <button
                    type="button"
                    onClick={() => setText(sug)}
                    className="rounded-full border border-border bg-surface px-3 py-1.5 text-sm hover:bg-surface-muted"
                  >
                    {sug}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <ol
          className={cn("space-y-3 overflow-y-auto p-3", messages.length ? "flex-1" : "hidden")}
          aria-live="polite"
          aria-busy={streaming}
        >
          {messages.map((m) => (
            <li
              key={m.id}
              className={cn(
                "max-w-[90%] rounded-lg px-3 py-2 text-sm",
                m.role === "user" ? "ml-auto bg-primary text-primary-foreground" : "bg-surface-muted",
              )}
            >
              {m.role === "assistant" ? (
                <Bot className="mb-1 size-4 text-muted-foreground" aria-hidden />
              ) : null}
              <p className="whitespace-pre-wrap break-words">
                {m.content || (m.id === "streaming" ? "..." : "")}
              </p>
              {m.toolAudit?.length ? (
                <div className="mt-2 flex flex-wrap gap-1">
                  {m.toolAudit.map((x, i) => (
                    <Badge key={i} tone={x.ok ? "info" : "warning"}>
                      <Wrench aria-hidden />
                      {x.ok ? t("ai.toolUsed", { tool: x.tool }) : t("ai.toolFailed", { tool: x.tool })}
                    </Badge>
                  ))}
                </div>
              ) : null}
              {m.role === "assistant" && m.memoryIds?.length ? (
                <details className="mt-2 text-xs">
                  <summary className="cursor-pointer text-muted-foreground">
                    {t("mem.usedInReply", { count: m.memoryIds.length })}
                  </summary>
                  <ul className="mt-1 space-y-1">
                    {m.memoryIds.map((id) => {
                      const item = memory?.items.find((i) => i.id === id);
                      return (
                        <li key={id} className="flex items-start justify-between gap-2">
                          <span className="break-words">{item ? item.content : t("mem.deletedItem")}</span>
                          {item ? (
                            <Button
                              size="iconSm"
                              variant="ghost"
                              aria-label={`${t("mem.forget")}: ${item.content.slice(0, 40)}`}
                              onClick={async () => {
                                await api(`/api/w/${workspaceId}/ai/memory/${id}`, { method: "DELETE" });
                                void reloadMemory();
                              }}
                            >
                              <Trash2 aria-hidden />
                            </Button>
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                </details>
              ) : null}
              {m.role === "assistant" && m.usage?.run && m.usage.run.status !== "completed" ? (
                <p className="mt-1 text-[11px] font-medium text-warning">
                  {t(`run.status.${m.usage.run.status}` as never)}
                  {m.usage.run.reason ? ` (${t(`run.reason.${m.usage.run.reason}` as never)})` : ""}
                </p>
              ) : null}
              {m.role === "assistant" && m.usage && m.usage.costKnown === false && m.provider ? (
                <p className="mt-1 text-[11px] text-muted-foreground">{t("run.costUnknown")}</p>
              ) : null}
              {m.content && m.id !== "streaming" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className={cn(
                    "mt-1 h-7 px-2 text-xs",
                    m.role === "user" ? "text-primary-foreground hover:text-foreground" : "",
                  )}
                  onClick={() => setRemember(m.content)}
                >
                  <Bookmark aria-hidden />
                  {t("mem.rememberThis")}
                </Button>
              ) : null}
              {m.role === "assistant" && m.provider ? (
                <p className="mt-1 text-[11px] text-muted-foreground">
                  {t("ai.handledBy", { provider: m.provider, model: m.model ?? "" })}
                  {m.usage?.cost
                    ? ` | ${t("ai.costEstimate", { cost: m.usage.cost.estimate.toFixed(4), currency: m.usage.cost.currency ?? "", date: m.usage.cost.rateSourceDate ?? "" })}`
                    : ""}
                </p>
              ) : null}
            </li>
          ))}
        </ol>
        {run ? (
          <div
            className="border-t border-border px-3 py-2 text-xs text-muted-foreground"
            role="status"
            aria-live="polite"
          >
            {t("run.plan", { steps: run.maxSteps, tools: run.tools.length, memories: run.memoryCount })}
            {streaming ? ` | ${t("run.step", { step: run.step, max: run.maxSteps + 1 })}` : ""}
            {run.status ? ` | ${t(`run.status.${run.status}` as never)}` : ""}
            {run.reason && run.status !== "completed" ? ` (${t(`run.reason.${run.reason}` as never)})` : ""}
            {!run.costKnown ? ` | ${t("run.costUnknown")}` : ""}
          </div>
        ) : null}
        {error ? (
          <div className="px-3">
            <Alert tone="danger" live>
              {typeof error === "string" ? error : errText(error)}
            </Alert>
          </div>
        ) : null}
        <form onSubmit={send} className="flex flex-wrap items-end gap-2 border-t border-border p-3">
          <label className="sr-only" htmlFor="ai-provider">
            {t("ai.provider")}
          </label>
          <Select
            id="ai-provider"
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
            className="h-10 w-auto"
          >
            {providers.map((p) => (
              <option key={p.provider} value={p.provider}>
                {p.provider} {p.model ? `(${p.model})` : ""}
              </option>
            ))}
          </Select>
          <label className="sr-only" htmlFor="ai-text">
            {t("ai.message")}
          </label>
          <Textarea
            id="ai-text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            maxLength={4000}
            rows={2}
            className="min-h-10 flex-1"
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                (e.currentTarget.form as HTMLFormElement).requestSubmit();
              }
            }}
          />
          {streaming ? (
            <Button variant="secondary" onClick={() => abortRef.current?.abort()} aria-label={t("ai.stop")}>
              <Square aria-hidden />
              {t("ai.stop")}
            </Button>
          ) : (
            <Button type="submit" aria-label={t("ai.send")}>
              <Send aria-hidden />
              {t("ai.send")}
            </Button>
          )}
        </form>
      </section>
      <Dialog
        open={Boolean(preview)}
        onOpenChange={(o) => !o && setPreview(null)}
        title={t("ai.contextTitle")}
        closeLabel={t("action.close")}
        wide
      >
        <pre className="max-h-[60vh] overflow-auto whitespace-pre-wrap rounded-md bg-surface-muted p-3 text-xs">
          {JSON.stringify(preview, null, 2)}
        </pre>
      </Dialog>
      <MemoryPanel
        workspaceId={workspaceId}
        open={memoryOpen}
        onOpenChange={setMemoryOpen}
        memory={memory}
        reload={reloadMemory}
      />
      <RememberDialog
        open={remember !== null}
        onOpenChange={(o) => !o && setRemember(null)}
        title={t("mem.rememberThis")}
        initial={{ content: remember ?? "", kind: "context" }}
        onSave={async (v) => {
          const r = await api(`/api/w/${workspaceId}/ai/memory`, { body: { ...v, sourceChatId: active } });
          if (!r.ok) return r.error;
          void reloadMemory();
          return null;
        }}
      />
    </div>
  );
}

/**
 * Chat-shaped empty state when no provider is enabled: explains who can enable one and where.
 * The composer is visible but disabled; nothing is sent and no answer is simulated.
 */
function AssistantUnconfigured({
  workspaceId,
  canConfigure,
}: {
  workspaceId: string;
  canConfigure: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="grid gap-4 lg:grid-cols-[16rem_1fr]">
      <aside className="min-w-0 space-y-2" aria-label={t("ai.chats")}>
        <Button variant="secondary" className="w-full" disabled>
          <Plus aria-hidden />
          {t("ai.newChat")}
        </Button>
        <p className="px-1 text-xs text-muted-foreground">{t("ai.noChats")}</p>
      </aside>
      <section
        className="flex min-h-[calc(100dvh-16rem)] min-w-0 flex-col rounded-lg border border-border bg-surface shadow-card"
        aria-label={t("ai.title")}
      >
        <div className="flex-1 space-y-4 p-4">
          <div className="flex max-w-2xl gap-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-full bg-accent text-accent-foreground">
              <Bot className="size-4" aria-hidden />
            </span>
            <div className="min-w-0 space-y-3 break-words rounded-lg bg-surface-muted px-4 py-3 text-sm">
              <p className="font-semibold">{t("ai.unconfiguredTitle")}</p>
              <p>{t("ai.noProviders")}</p>
              <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
                <li>{t("ai.setupStep1")}</li>
                <li>{t("ai.setupStep2")}</li>
                <li>{t("ai.setupStep3")}</li>
              </ol>
              <p className="text-xs text-muted-foreground">{t("ai.unconfiguredNote")}</p>
              <div className="flex flex-wrap gap-2 pt-1">
                {canConfigure ? (
                  <Button asChild size="sm" className="h-auto min-h-8 whitespace-normal py-1.5 text-left">
                    <Link href={`/w/${workspaceId}/integrations`}>
                      <Settings aria-hidden />
                      {t("ai.openSettings")}
                    </Link>
                  </Button>
                ) : null}
                <Button
                  asChild
                  size="sm"
                  variant="secondary"
                  className="h-auto min-h-8 whitespace-normal py-1.5 text-left"
                >
                  <Link href="/docs/guides/assistant">
                    <BookOpen aria-hidden />
                    {t("ai.readGuide")}
                  </Link>
                </Button>
              </div>
            </div>
          </div>
        </div>
        <div className="flex items-end gap-2 border-t border-border p-3">
          <label className="sr-only" htmlFor="ai-text-disabled">
            {t("ai.message")}
          </label>
          <Textarea
            id="ai-text-disabled"
            disabled
            rows={2}
            placeholder={t("ai.composerDisabled")}
            className="min-h-10 flex-1"
          />
          <Button disabled aria-label={t("ai.send")}>
            <Send aria-hidden />
            {t("ai.send")}
          </Button>
        </div>
      </section>
    </div>
  );
}
