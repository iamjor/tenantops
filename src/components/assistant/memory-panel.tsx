"use client";
import * as React from "react";
import { Check, Pencil, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Drawer, Dialog } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { RelTime } from "@/components/rel-time";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, type ApiError } from "@/lib/api-client";
import { useLoad } from "@/lib/use-load";

export type MemoryItem = {
  id: string;
  kind: "preference" | "context";
  status: "proposed" | "accepted";
  content: string;
  source: "user" | "assistant_proposal";
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
};
export type MemoryState = {
  settings: { enabled: boolean; retentionDays: number };
  limits: { maxChars: number; maxAccepted: number; maxProposed: number };
  items: MemoryItem[];
};

export function useMemory(workspaceId: string) {
  const [state, setState] = React.useState<MemoryState | null>(null);
  const reload = React.useCallback(async () => {
    const r = await api<MemoryState>(`/api/w/${workspaceId}/ai/memory`);
    if (r.ok) setState(r.data);
  }, [workspaceId]);
  useLoad(reload);
  return { state, reload };
}

/** Dialog for "Remember this" and for editing. Saving is always a deliberate user action. */
export function RememberDialog({
  open,
  onOpenChange,
  initial,
  title,
  onSave,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  initial: { content: string; kind: "preference" | "context" };
  title: string;
  onSave: (v: { content: string; kind: "preference" | "context" }) => Promise<ApiError | null>;
}) {
  const { t } = useI18n();
  const errText = useErrorText();
  const [error, setError] = React.useState<ApiError | null>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={t("mem.dialogNote")}
      closeLabel={t("action.close")}
    >
      <form
        className="space-y-3"
        onSubmit={async (e) => {
          e.preventDefault();
          const f = new FormData(e.currentTarget);
          const err = await onSave({
            content: String(f.get("content") ?? ""),
            kind: f.get("kind") === "preference" ? "preference" : "context",
          });
          setError(err);
          if (!err) onOpenChange(false);
        }}
      >
        <Field id="mem-content" label={t("mem.content")} hint={t("mem.contentHint")}>
          <Textarea
            name="content"
            defaultValue={initial.content.slice(0, 500)}
            maxLength={500}
            rows={4}
            required
          />
        </Field>
        <Field id="mem-kind" label={t("mem.kind")}>
          <Select name="kind" defaultValue={initial.kind}>
            <option value="preference">{t("mem.kind.preference")}</option>
            <option value="context">{t("mem.kind.context")}</option>
          </Select>
        </Field>
        {error ? (
          <Alert tone="danger" live>
            {errText(error)}
          </Alert>
        ) : null}
        <Button type="submit">{t("action.save")}</Button>
      </form>
    </Dialog>
  );
}

export function MemoryPanel({
  workspaceId,
  open,
  onOpenChange,
  memory,
  reload,
}: {
  workspaceId: string;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  memory: MemoryState | null;
  reload: () => Promise<void>;
}) {
  const { t, announce } = useI18n();
  const errText = useErrorText();
  const [error, setError] = React.useState<ApiError | null>(null);
  const [edit, setEdit] = React.useState<MemoryItem | null>(null);
  const [adding, setAdding] = React.useState(false);
  const act = async (fn: () => Promise<{ ok: boolean; error?: ApiError }>, msg: string) => {
    const r = await fn();
    if (!r.ok) return setError(r.error ?? null);
    setError(null);
    announce(msg);
    await reload();
  };
  const proposed = memory?.items.filter((i) => i.status === "proposed") ?? [];
  const accepted = memory?.items.filter((i) => i.status === "accepted") ?? [];
  const row = (m: MemoryItem) => (
    <li key={m.id} className="space-y-2 rounded-md border border-border p-3 text-sm">
      <p className="whitespace-pre-wrap break-words">{m.content}</p>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Badge tone={m.kind === "preference" ? "info" : "neutral"}>{t(`mem.kind.${m.kind}`)}</Badge>
        <span>{m.source === "user" ? t("mem.sourceUser") : t("mem.sourceAssistant")}</span>
        <span>
          {t("mem.created")} <RelTime iso={m.createdAt} />
        </span>
        {m.lastUsedAt ? (
          <span>
            {t("mem.lastUsed")} <RelTime iso={m.lastUsedAt} />
          </span>
        ) : null}
        <span>
          {t("mem.expires")} <RelTime iso={m.expiresAt} />
        </span>
      </div>
      <div className="flex flex-wrap gap-1">
        {m.status === "proposed" ? (
          <Button
            size="sm"
            onClick={() =>
              act(
                () =>
                  api(`/api/w/${workspaceId}/ai/memory/${m.id}`, { method: "PATCH", body: { accept: true } }),
                t("mem.accepted"),
              )
            }
          >
            <Check aria-hidden />
            {t("mem.accept")}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          onClick={() => setEdit(m)}
          aria-label={`${t("action.edit")}: ${m.content.slice(0, 40)}`}
        >
          <Pencil aria-hidden />
          {t("action.edit")}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            act(() => api(`/api/w/${workspaceId}/ai/memory/${m.id}`, { method: "DELETE" }), t("mem.deleted"))
          }
          aria-label={`${m.status === "proposed" ? t("mem.reject") : t("mem.forget")}: ${m.content.slice(0, 40)}`}
        >
          <Trash2 aria-hidden />
          {m.status === "proposed" ? t("mem.reject") : t("mem.forget")}
        </Button>
      </div>
    </li>
  );
  return (
    <Drawer open={open} onOpenChange={onOpenChange} title={t("mem.title")} closeLabel={t("action.close")}>
      <div className="space-y-5">
        <form
          className="space-y-3 rounded-md border border-border p-3"
          onSubmit={async (e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            await act(
              () =>
                api(`/api/w/${workspaceId}/ai/memory/settings`, {
                  body: { enabled: f.get("enabled") === "on", retentionDays: Number(f.get("retention")) },
                }),
              t("action.saved"),
            );
          }}
        >
          <Checkbox
            name="enabled"
            id="mem-enabled"
            defaultChecked={memory?.settings.enabled ?? false}
            label={t("mem.enable")}
          />
          <Field id="mem-retention" label={t("mem.retention")} hint={t("mem.retentionHint")}>
            <Input
              name="retention"
              type="number"
              min={1}
              max={730}
              defaultValue={memory?.settings.retentionDays ?? 180}
            />
          </Field>
          <Button type="submit" size="sm">
            {t("action.save")}
          </Button>
        </form>
        <Alert tone="info">{t("mem.disclosure")}</Alert>
        {error ? (
          <Alert tone="danger" live>
            {errText(error)}
          </Alert>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">
            {t("mem.saved", { count: accepted.length, max: memory?.limits.maxAccepted ?? 50 })}
          </h3>
          <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
            {t("mem.add")}
          </Button>
        </div>
        {proposed.length ? (
          <section aria-labelledby="mem-proposed" className="space-y-2">
            <h3 id="mem-proposed" className="text-sm font-semibold">
              {t("mem.proposed")}
            </h3>
            <p className="text-xs text-muted-foreground">{t("mem.proposedHint")}</p>
            <ul className="space-y-2">{proposed.map(row)}</ul>
          </section>
        ) : null}
        {accepted.length ? (
          <ul className="space-y-2">{accepted.map(row)}</ul>
        ) : (
          <p className="text-sm text-muted-foreground">{t("mem.none")}</p>
        )}
      </div>
      <RememberDialog
        open={Boolean(edit) || adding}
        onOpenChange={(o) => {
          if (!o) {
            setEdit(null);
            setAdding(false);
          }
        }}
        title={edit ? t("mem.edit") : t("mem.add")}
        initial={{ content: edit?.content ?? "", kind: edit?.kind ?? "context" }}
        onSave={async (v) => {
          const r = edit
            ? await api(`/api/w/${workspaceId}/ai/memory/${edit.id}`, { method: "PATCH", body: v })
            : await api(`/api/w/${workspaceId}/ai/memory`, { body: v });
          if (!r.ok) return r.error;
          announce(t("action.saved"));
          await reload();
          return null;
        }}
      />
    </Drawer>
  );
}
