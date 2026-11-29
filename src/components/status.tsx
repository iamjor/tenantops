"use client";
import {
  AlertCircle,
  AlertTriangle,
  Ban,
  CheckCircle2,
  CircleDashed,
  Clock,
  HelpCircle,
  Info,
  Loader2,
  PauseCircle,
  XCircle,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/components/providers";
import { useFormat } from "@/components/format";
import type { MessageKey } from "@/lib/i18n";

type Tone = "neutral" | "info" | "success" | "warning" | "danger" | "demo";

export function SeverityBadge({ severity }: { severity: string }) {
  const { tx } = useI18n();
  const map: Record<string, [Tone, typeof Info]> = {
    info: ["info", Info],
    low: ["neutral", CircleDashed],
    medium: ["warning", AlertTriangle],
    high: ["danger", AlertCircle],
    critical: ["danger", XCircle],
  };
  const [tone, Icon] = map[severity] ?? ["neutral", HelpCircle];
  return (
    <Badge tone={tone}>
      <Icon aria-hidden />
      {tx(`sev.${severity}`)}
    </Badge>
  );
}

export function JobStateBadge({ state }: { state: string }) {
  const { tx } = useI18n();
  const map: Record<string, [Tone, typeof Info, boolean?]> = {
    queued: ["neutral", Clock],
    running: ["info", Loader2, true],
    awaiting_approval: ["warning", PauseCircle],
    submitted_external: ["info", Loader2, true],
    verifying: ["info", Loader2, true],
    succeeded: ["success", CheckCircle2],
    partially_succeeded: ["warning", AlertTriangle],
    failed: ["danger", XCircle],
    cancel_requested: ["warning", Ban],
    cancelled: ["neutral", Ban],
    unknown_external_outcome: ["warning", HelpCircle],
    pending: ["neutral", Clock],
    skipped: ["neutral", CircleDashed],
    blocked: ["danger", Ban],
    // Presentation-only step states derived from stored evidence (detail.status).
    partial: ["warning", AlertTriangle],
    deferred: ["info", Clock],
  };
  const [tone, Icon, spin] = map[state] ?? ["neutral", HelpCircle];
  const key = tx(`job.${state}`) !== `job.${state}` ? `job.${state}` : `step.${state}`;
  return (
    <Badge tone={tone}>
      <Icon aria-hidden className={spin ? "motion-safe:animate-spin" : undefined} />
      {tx(key)}
    </Badge>
  );
}

export function CapabilityBadge({ state }: { state: string }) {
  const { tx } = useI18n();
  const tone: Tone =
    state === "available"
      ? "success"
      : state === "not_licensed" || state === "missing_consent" || state === "insufficient_role_or_scope"
        ? "danger"
        : state === "temporarily_unavailable" || state === "stale"
          ? "warning"
          : "neutral";
  const Icon =
    state === "available"
      ? CheckCircle2
      : tone === "danger"
        ? XCircle
        : tone === "warning"
          ? AlertTriangle
          : HelpCircle;
  return (
    <Badge tone={tone} title={tx(`cap.hint.${state}`)}>
      <Icon aria-hidden />
      {tx(`cap.${state}`)}
    </Badge>
  );
}

export type FreshnessView = {
  source?: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastStatus: string | null;
};

/** Per-source freshness. Never claims data is current when the last attempt failed. */
export function Freshness({ f, capability }: { f: FreshnessView | null; capability?: string | null }) {
  const { t } = useI18n();
  const fmt = useFormat();
  if (!f) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      {f.lastSuccessAt ? (
        <span>{t("fresh.lastSuccess", { time: fmt.rel(f.lastSuccessAt) })}</span>
      ) : f.lastAttemptAt && (f.lastStatus === "partial" || f.lastStatus === "running") ? (
        // Records from an incomplete collection are shown; there is just no complete one yet.
        <span>{t("fresh.noCompleteYet", { time: fmt.rel(f.lastAttemptAt) })}</span>
      ) : (
        <span>{t("fresh.never")}</span>
      )}
      {f.lastStatus === "failed" ? (
        <Badge tone="danger">
          <XCircle aria-hidden />
          {t("fresh.failedLast")}
        </Badge>
      ) : f.lastStatus === "partial" ? (
        <Badge tone="warning">
          <AlertTriangle aria-hidden />
          {t("fresh.partial")}
        </Badge>
      ) : f.lastStatus === "running" ? (
        <Badge tone="info">
          <Loader2 aria-hidden className="motion-safe:animate-spin" />
          {t("fresh.running")}
        </Badge>
      ) : null}
      {capability && capability !== "available" ? <CapabilityBadge state={capability} /> : null}
    </div>
  );
}

export function YesNo({
  v,
  yes = "val.yes",
  no = "val.no",
}: {
  v: unknown;
  yes?: MessageKey;
  no?: MessageKey;
}) {
  const { t } = useI18n();
  if (v === true) return <span>{t(yes)}</span>;
  if (v === false) return <span>{t(no)}</span>;
  return <span className="text-muted-foreground">{t("val.unknown")}</span>;
}
