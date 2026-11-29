"use client";
import * as React from "react";
import { useLoad } from "@/lib/use-load";
import { CalendarDays, ChevronLeft, ChevronRight, Columns3, List, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea, Checkbox } from "@/components/ui/field";
import { Alert } from "@/components/ui/alert";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api, query, type ApiError } from "@/lib/api-client";
import { addDays, dateInZone, formatDate, formatDateTime, timeInZone } from "@/lib/time";
import { cn } from "@/lib/utils";

type Task = {
  id: string;
  title: string;
  notes: string | null;
  status: "todo" | "in_progress" | "blocked" | "done";
  priority: "low" | "normal" | "high" | "urgent";
  visibility: "private" | "shared";
  ownerId: string;
  assigneeId: string | null;
  dueAt: string | null;
  dueDate: string | null;
  sourceFindingId: string | null;
  sourceJobId: string | null;
  version: number;
};
type Member = { userId: string; displayName: string };
const STATUSES = ["todo", "in_progress", "blocked", "done"] as const;
const PRIORITIES = ["low", "normal", "high", "urgent"] as const;

function dueKey(t: Task, tz: string): string | null {
  if (t.dueDate) return t.dueDate;
  if (t.dueAt) return dateInZone(new Date(t.dueAt), tz);
  return null;
}

function isOverdue(t: Task, tz: string): boolean {
  if (t.status === "done") return false;
  if (t.dueAt) return Date.parse(t.dueAt) < Date.now();
  if (t.dueDate) return t.dueDate < dateInZone(new Date(), tz);
  return false;
}

export function TaskManager({
  workspaceId,
  me,
  members,
}: {
  workspaceId: string;
  me: string;
  members: Member[];
}) {
  const { t, tx, locale, announce } = useI18n();
  const errText = useErrorText();
  const [view, setView] = React.useState<"list" | "board" | "calendar">("list");
  const [scope, setScope] = React.useState<"all" | "mine" | "team">("all");
  const [due, setDue] = React.useState<"" | "overdue" | "soon">("");
  const [source, setSource] = React.useState<"" | "finding" | "job" | "manual">("");
  const [month, setMonth] = React.useState(() => new Date().toISOString().slice(0, 7));
  const [tasks, setTasks] = React.useState<Task[]>([]);
  const [tz, setTz] = React.useState("Europe/Berlin");
  const [error, setError] = React.useState<ApiError | null>(null);
  const [editing, setEditing] = React.useState<Task | "new" | null>(null);

  const load = React.useCallback(async () => {
    const range = view === "calendar" ? { from: `${month}-01`, to: addDays(`${month}-01`, 41) } : {};
    const r = await api<{ items: Task[]; timezone: string }>(
      `/api/w/${workspaceId}/tasks${query({ scope, due, source, pageSize: 200, ...range })}`,
    );
    if (r.ok) {
      setTasks(r.data.items);
      setTz(r.data.timezone);
      setError(null);
    } else setError(r.error);
  }, [workspaceId, scope, due, source, view, month]);
  useLoad(load);

  const patch = async (task: Task, body: Partial<Task> & Record<string, unknown>) => {
    const r = await api(`/api/w/${workspaceId}/tasks/${task.id}`, {
      method: "PATCH",
      body: { ...body, version: task.version },
    });
    if (!r.ok) return setError(r.error);
    announce(t("action.saved"));
    void load();
  };
  const memberName = (id: string | null) =>
    id ? (members.find((m) => m.userId === id)?.displayName ?? "-") : t("tasks.unassigned");
  const dueText = (task: Task) =>
    task.dueAt
      ? formatDateTime(task.dueAt, locale, tz)
      : task.dueDate
        ? `${formatDate(task.dueDate, locale)} (${t("tasks.allDay")})`
        : "-";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div role="group" aria-label={t("tasks.title")} className="flex rounded-md border border-border">
          {(
            [
              ["list", List, "tasks.list"],
              ["board", Columns3, "tasks.board"],
              ["calendar", CalendarDays, "tasks.calendar"],
            ] as const
          ).map(([v, Icon, label]) => (
            <Button
              key={v}
              variant="ghost"
              size="sm"
              aria-pressed={view === v}
              className={cn(
                "rounded-none first:rounded-l-md last:rounded-r-md",
                view === v && "bg-accent text-accent-foreground",
              )}
              onClick={() => setView(v)}
            >
              <Icon aria-hidden />
              {/* Icon-only on very narrow screens; the label stays available to assistive technology. */}
              <span className="sr-only sm:not-sr-only">{t(label)}</span>
            </Button>
          ))}
        </div>
        {[
          {
            id: "tf-scope",
            label: t("tasks.title"),
            value: scope,
            set: (v: string) => setScope(v as never),
            opts: [
              ["all", "tasks.filter.all"],
              ["mine", "tasks.filter.mine"],
              ["team", "tasks.filter.team"],
            ],
          },
          {
            id: "tf-due",
            label: t("tasks.field.dueDate"),
            value: due,
            set: (v: string) => setDue(v as never),
            opts: [
              ["", "table.filterAll"],
              ["overdue", "tasks.filter.overdue"],
              ["soon", "tasks.filter.soon"],
            ],
          },
          {
            id: "tf-src",
            label: t("tasks.filter.source"),
            value: source,
            set: (v: string) => setSource(v as never),
            opts: [
              ["", "table.filterAll"],
              ["finding", "tasks.source.finding"],
              ["job", "tasks.source.job"],
              ["manual", "tasks.source.manual"],
            ],
          },
        ].map((f) => (
          <div key={f.id} className="flex flex-col gap-1">
            <label htmlFor={f.id} className="text-xs text-muted-foreground">
              {f.label}
            </label>
            <Select id={f.id} value={f.value} onChange={(e) => f.set(e.target.value)} className="h-9 w-auto">
              {f.opts.map(([v, l]) => (
                <option key={v} value={v}>
                  {tx(l!)}
                </option>
              ))}
            </Select>
          </div>
        ))}
        <span className="text-xs text-muted-foreground">{t("tasks.timezone", { tz })}</span>
        <Button className="ml-auto" onClick={() => setEditing("new")}>
          <Plus aria-hidden />
          {t("tasks.new")}
        </Button>
      </div>
      {error ? (
        <Alert tone="danger" live>
          {errText(error)}
        </Alert>
      ) : null}

      {view === "list" ? (
        <ul className="divide-y divide-border rounded-lg border border-border bg-surface">
          {tasks.map((task) => (
            <li key={task.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
              <input
                type="checkbox"
                className="size-4 accent-[var(--primary)]"
                checked={task.status === "done"}
                onChange={(e) => void patch(task, { status: e.target.checked ? "done" : "todo" })}
                aria-label={`${t("tasks.status.done")}: ${task.title}`}
              />
              <button
                className={cn(
                  "min-w-0 flex-1 text-left font-medium wrap-anywhere hover:underline",
                  task.status === "done" && "text-muted-foreground line-through",
                )}
                onClick={() => setEditing(task)}
              >
                {task.title}
              </button>
              <Badge
                tone={
                  task.priority === "urgent" ? "danger" : task.priority === "high" ? "warning" : "neutral"
                }
              >
                {tx(`tasks.priority.${task.priority}`)}
              </Badge>
              <Badge tone={task.visibility === "shared" ? "info" : "neutral"}>
                {tx(`tasks.visibility.${task.visibility}`)}
              </Badge>
              {task.sourceFindingId ? <Badge>{t("tasks.source.finding")}</Badge> : null}
              <span className="text-xs text-muted-foreground">{memberName(task.assigneeId)}</span>
              <span
                className={cn(
                  "text-xs",
                  isOverdue(task, tz) ? "font-semibold text-danger" : "text-muted-foreground",
                )}
              >
                {isOverdue(task, tz) ? `${t("tasks.overdue")}: ` : ""}
                {dueText(task)}
              </span>
            </li>
          ))}
          {!tasks.length ? (
            <li className="px-4 py-8 text-center text-sm text-muted-foreground">{t("tasks.none")}</li>
          ) : null}
        </ul>
      ) : null}

      {view === "board" ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
          {STATUSES.map((st) => (
            <section
              key={st}
              className="rounded-lg border border-border bg-surface-muted p-2"
              aria-label={tx(`tasks.status.${st}`)}
            >
              <h2 className="px-1 pb-2 text-sm font-semibold">
                {tx(`tasks.status.${st}`)} ({tasks.filter((x) => x.status === st).length})
              </h2>
              <ul className="space-y-2">
                {tasks
                  .filter((x) => x.status === st)
                  .map((task) => (
                    <li
                      key={task.id}
                      className="rounded-md border border-border bg-surface p-2 text-sm shadow-card"
                    >
                      <button
                        className="text-left font-medium wrap-anywhere hover:underline"
                        onClick={() => setEditing(task)}
                      >
                        {task.title}
                      </button>
                      <p
                        className={cn(
                          "mt-1 text-xs",
                          isOverdue(task, tz) ? "text-danger" : "text-muted-foreground",
                        )}
                      >
                        {dueText(task)}
                      </p>
                      <label className="mt-2 flex items-center gap-2 text-xs">
                        <span className="sr-only">{t("tasks.field.status")}</span>
                        <Select
                          value={task.status}
                          onChange={(e) => void patch(task, { status: e.target.value as Task["status"] })}
                          className="h-8 text-xs"
                          aria-label={`${t("tasks.field.status")}: ${task.title}`}
                        >
                          {STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {tx(`tasks.status.${s}`)}
                            </option>
                          ))}
                        </Select>
                      </label>
                    </li>
                  ))}
              </ul>
            </section>
          ))}
        </div>
      ) : null}

      {view === "calendar" ? (
        <MonthCalendar month={month} setMonth={setMonth} tasks={tasks} tz={tz} onOpen={setEditing} />
      ) : null}

      {editing ? (
        <TaskDialog
          workspaceId={workspaceId}
          me={me}
          members={members}
          task={editing === "new" ? null : editing}
          tz={tz}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            announce(t("action.saved"));
            void load();
          }}
        />
      ) : null}
    </div>
  );
}

function MonthCalendar({
  month,
  setMonth,
  tasks,
  tz,
  onOpen,
}: {
  month: string;
  setMonth: (m: string) => void;
  tasks: Task[];
  tz: string;
  onOpen: (t: Task) => void;
}) {
  const { t, locale } = useI18n();
  const first = `${month}-01`;
  const [y, m] = month.split("-").map(Number) as [number, number];
  const startDow = (new Date(Date.UTC(y, m - 1, 1)).getUTCDay() + 6) % 7; // Monday first
  const gridStart = addDays(first, -startDow);
  const days = Array.from({ length: 42 }, (_, i) => addDays(gridStart, i));
  const today = dateInZone(new Date(), tz);
  const byDay = new Map<string, Task[]>();
  for (const task of tasks) {
    const k = dueKey(task, tz);
    if (k) byDay.set(k, [...(byDay.get(k) ?? []), task]);
  }
  const shift = (delta: number) => {
    const d = new Date(Date.UTC(y, m - 1 + delta, 1));
    setMonth(d.toISOString().slice(0, 7));
  };
  const weekdays = Array.from({ length: 7 }, (_, i) =>
    new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-GB", {
      weekday: "short",
      timeZone: "UTC",
    }).format(new Date(Date.UTC(2024, 0, 1 + i))),
  );
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Button variant="secondary" size="iconSm" onClick={() => shift(-1)} aria-label={t("tasks.monthPrev")}>
          <ChevronLeft aria-hidden />
        </Button>
        <h2 className="min-w-40 text-center font-semibold" aria-live="polite">
          {new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-GB", {
            month: "long",
            year: "numeric",
            timeZone: "UTC",
          }).format(new Date(Date.UTC(y, m - 1, 1)))}
        </h2>
        <Button variant="secondary" size="iconSm" onClick={() => shift(1)} aria-label={t("tasks.monthNext")}>
          <ChevronRight aria-hidden />
        </Button>
        <Button variant="ghost" size="sm" onClick={() => setMonth(today.slice(0, 7))}>
          {t("tasks.today")}
        </Button>
        <span className="ml-auto text-xs text-muted-foreground">{t("tasks.calendarNote")}</span>
      </div>
      <div className="relative overflow-x-auto" role="region" aria-label={t("tasks.calendar")} tabIndex={0}>
        <table className="w-full min-w-[640px] table-fixed border-collapse text-xs">
          <caption className="sr-only">{t("tasks.calendar")}</caption>
          <thead>
            <tr>
              {weekdays.map((w) => (
                <th key={w} scope="col" className="py-1 font-medium text-muted-foreground">
                  {w}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: 6 }, (_, row) => (
              <tr key={row}>
                {days.slice(row * 7, row * 7 + 7).map((d) => (
                  <td
                    key={d}
                    className={cn(
                      "h-24 border border-border p-1 align-top",
                      d.slice(0, 7) !== month && "bg-surface-muted text-muted-foreground",
                      d === today && "outline outline-2 -outline-offset-2 outline-primary",
                    )}
                  >
                    <div className="mb-1 font-medium">
                      <time dateTime={d}>{Number(d.slice(8))}</time>
                    </div>
                    <ul className="space-y-0.5">
                      {(byDay.get(d) ?? []).slice(0, 4).map((task) => (
                        <li key={task.id}>
                          <button
                            onClick={() => onOpen(task)}
                            className={cn(
                              "w-full truncate rounded px-1 text-left hover:underline",
                              task.status === "done"
                                ? "bg-neutral-bg line-through"
                                : isOverdue(task, tz)
                                  ? "bg-danger-bg text-danger"
                                  : "bg-accent text-accent-foreground",
                            )}
                          >
                            {task.dueAt ? `${timeInZone(new Date(task.dueAt), tz)} ` : ""}
                            {task.title}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function TaskDialog({
  workspaceId,
  me,
  members,
  task,
  tz,
  onClose,
  onSaved,
}: {
  workspaceId: string;
  me: string;
  members: Member[];
  task: Task | null;
  tz: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t, tx } = useI18n();
  const errText = useErrorText();
  const [error, setError] = React.useState<ApiError | null>(null);
  const [visibility, setVisibility] = React.useState(task?.visibility ?? "private");
  const [allDay, setAllDay] = React.useState(Boolean(task?.dueDate) || !task?.dueAt);
  const initialDate = task ? (dueKey(task, tz) ?? "") : "";
  const initialTime = task?.dueAt ? timeInZone(new Date(task.dueAt), tz) : "";
  const canEditVisibility = !task || task.ownerId === me;
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const date = String(f.get("dueDate") ?? "");
    const time = allDay ? "" : String(f.get("dueTime") ?? "");
    const body: Record<string, unknown> = {
      title: f.get("title"),
      notes: f.get("notes") || null,
      status: f.get("status"),
      priority: f.get("priority"),
      ...(canEditVisibility ? { visibility } : {}),
      assigneeId: f.get("assignee") || null,
      dueDate: date || null,
      dueTime: date && time ? time : null,
      timezone: tz,
    };
    const r = task
      ? await api(`/api/w/${workspaceId}/tasks/${task.id}`, {
          method: "PATCH",
          body: { ...body, version: task.version },
        })
      : await api(`/api/w/${workspaceId}/tasks`, { body });
    if (!r.ok) return setError(r.error);
    onSaved();
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={task ? task.title : t("tasks.new")}
      closeLabel={t("action.close")}
      wide
    >
      <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
        <Field id="task-title" label={t("tasks.field.title")} className="sm:col-span-2">
          <Input name="title" required maxLength={200} defaultValue={task?.title} />
        </Field>
        <Field id="task-notes" label={t("tasks.field.notes")} className="sm:col-span-2">
          <Textarea name="notes" maxLength={5000} defaultValue={task?.notes ?? ""} />
        </Field>
        <Field id="task-status" label={t("tasks.field.status")}>
          <Select name="status" defaultValue={task?.status ?? "todo"}>
            {STATUSES.map((s) => (
              <option key={s} value={s}>
                {tx(`tasks.status.${s}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="task-priority" label={t("tasks.field.priority")}>
          <Select name="priority" defaultValue={task?.priority ?? "normal"}>
            {PRIORITIES.map((s) => (
              <option key={s} value={s}>
                {tx(`tasks.priority.${s}`)}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="task-visibility" label={t("tasks.field.visibility")}>
          <Select
            value={visibility}
            onChange={(e) => setVisibility(e.target.value as Task["visibility"])}
            disabled={!canEditVisibility}
          >
            <option value="private">{t("tasks.visibility.private")}</option>
            <option value="shared">{t("tasks.visibility.shared")}</option>
          </Select>
        </Field>
        <Field id="task-assignee" label={t("tasks.field.assignee")}>
          <Select name="assignee" defaultValue={task?.assigneeId ?? ""}>
            <option value="">{t("tasks.unassigned")}</option>
            {(visibility === "private" ? members.filter((m) => m.userId === me) : members).map((m) => (
              <option key={m.userId} value={m.userId}>
                {m.displayName}
              </option>
            ))}
          </Select>
        </Field>
        <Field id="task-due" label={t("tasks.field.dueDate")}>
          <Input name="dueDate" type="date" defaultValue={initialDate} />
        </Field>
        <div className="flex flex-col gap-1.5">
          <Checkbox
            label={t("tasks.allDay")}
            checked={allDay}
            onChange={(e) => setAllDay(e.target.checked)}
          />
          {!allDay ? (
            <Field id="task-time" label={t("tasks.field.dueTime")}>
              <Input name="dueTime" type="time" defaultValue={initialTime} />
            </Field>
          ) : null}
        </div>
        <p className="text-xs text-muted-foreground sm:col-span-2">{t("tasks.timezone", { tz })}</p>
        {error ? (
          <Alert tone="danger" live className="sm:col-span-2">
            {errText(error)}
          </Alert>
        ) : null}
        <div className="flex flex-wrap gap-2 sm:col-span-2">
          <Button type="submit">{t("action.save")}</Button>
          <Button variant="secondary" onClick={onClose}>
            {t("action.cancel")}
          </Button>
          {task ? (
            <Button
              variant="ghost"
              className="ml-auto text-danger"
              onClick={async () => {
                if (!window.confirm(t("tasks.deleteConfirm"))) return;
                const r = await api(`/api/w/${workspaceId}/tasks/${task.id}`, { method: "DELETE" });
                if (!r.ok) return setError(r.error);
                onSaved();
              }}
            >
              <Trash2 aria-hidden />
              {t("action.delete")}
            </Button>
          ) : null}
        </div>
      </form>
    </Dialog>
  );
}
