"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/field";
import { JobStateBadge } from "@/components/status";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { useFormat } from "@/components/format";
import { api, type ApiError } from "@/lib/api-client";
import { ReauthPanel } from "./reauth";

export type ReviewData = {
  preview: {
    id: string;
    kind: string;
    status: string;
    scope: Record<string, unknown>;
    policy: Record<string, unknown>;
    candidates: Record<string, unknown>[];
    exclusions: Record<string, unknown>[];
    summary: Record<string, unknown>;
    exactManifest: boolean;
    permanent: boolean;
    dataAsOf: string;
    hash: string;
    expiresAt: string;
    createdVia: string;
  };
  job: { id: string; state: string } | null;
};

const NOTES: Record<string, string[]> = {
  "sp.recycle_purge": ["ops.purgePermanentNote", "ops.retentionGateNote"],
  "sp.version_trim": ["ops.retentionGateNote", "ops.retentionNote"],
  "identity.revoke_sessions": ["ops.revokeNote"],
  "intune.sync": ["ops.syncNote"],
  "license.change": ["ops.licenseNote"],
};

function label(c: Record<string, unknown>): string {
  return String(
    c.label ?? c.leafName ?? c.userPrincipalName ?? c.siteUrl ?? c.deviceId ?? c.userId ?? c.id ?? "-",
  );
}

export function OperationReview({
  workspaceId,
  data,
  canApprove,
  recentReauth,
  identityKind,
  entraStepUpAvailable,
}: {
  workspaceId: string;
  data: ReviewData;
  canApprove: boolean;
  recentReauth: boolean;
  identityKind: "local" | "entra";
  entraStepUpAvailable: boolean;
}) {
  const { t, tx, announce } = useI18n();
  const errText = useErrorText();
  const fmt = useFormat();
  const router = useRouter();
  const p = data.preview;
  const [reauthed, setReauthed] = React.useState(recentReauth);
  const [confirmed, setConfirmed] = React.useState(false);
  const [error, setError] = React.useState<ApiError | null>(null);
  const [busy, setBusy] = React.useState(false);
  const s = p.summary;
  const groupLicense = s.licenseEffect === "group_based_licensing_changes_follow";
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{tx(`opk.${p.kind}`)}</CardTitle>
            <Badge
              tone={
                p.status === "ready"
                  ? "warning"
                  : p.status === "executed" || p.status === "approved"
                    ? "success"
                    : "neutral"
              }
            >
              {tx(`ops.status.${p.status}`)}
            </Badge>
            {data.job ? <JobStateBadge state={data.job.state} /> : null}
          </div>
          {data.job && p.status !== "ready" ? (
            <Link href={`/w/${workspaceId}/jobs/${data.job.id}`}>{t("ops.viewJob")}</Link>
          ) : null}
        </CardHeader>
        <CardBody className="space-y-3 text-sm">
          {p.permanent ? (
            <Alert tone="danger" title={t("ops.permanent")} />
          ) : (
            <Alert tone="warning">{t("ops.notPermanent")}</Alert>
          )}
          <Alert tone={p.exactManifest ? "info" : "warning"}>
            {p.exactManifest ? t("ops.exact") : t("ops.estimate")}
          </Alert>
          {(NOTES[p.kind] ?? []).map((k) => (
            <Alert key={k} tone="info">
              {tx(k)}
            </Alert>
          ))}
          {groupLicense ? <Alert tone="warning">{t("ops.groupLicenseNote")}</Alert> : null}
          {s.teamsOwnerSyncDelay ? <Alert tone="info">{t("ops.teamsOwnerNote")}</Alert> : null}
          <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-[auto_1fr]">
            <dt className="text-muted-foreground">{t("ops.scope")}</dt>
            <dd className="break-all">
              {Object.entries(p.scope)
                .filter(([k]) => k !== "retentionEvidence")
                .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.length : String(v)}`)
                .join(" | ")}
            </dd>
            {p.scope.retentionEvidence && typeof p.scope.retentionEvidence === "object" ? (
              <>
                <dt className="text-muted-foreground">{t("ops.retentionEvidence")}</dt>
                <dd>
                  {t("ops.retentionEvidenceValue", {
                    at: fmt.dt(
                      String((p.scope.retentionEvidence as { collectedAt?: string }).collectedAt ?? ""),
                    ),
                    hours: String((p.scope.retentionEvidence as { maxAgeHours?: number }).maxAgeHours ?? "-"),
                  })}
                </dd>
              </>
            ) : null}
            <dt className="text-muted-foreground">{t("ops.policy")}</dt>
            <dd className="break-all">
              {Object.entries(p.policy)
                .filter(([k]) => k !== "changes")
                .map(([k, v]) => `${k}: ${String(v)}`)
                .join(" | ") || "-"}
            </dd>
            <dt className="text-muted-foreground">{t("ops.dataAsOf")}</dt>
            <dd>{fmt.dt(p.dataAsOf)}</dd>
            <dt className="text-muted-foreground">{t("ops.expires")}</dt>
            <dd>{fmt.dt(p.expiresAt)}</dd>
            <dt className="text-muted-foreground">{t("ops.hash")}</dt>
            <dd className="break-all font-mono text-xs">{p.hash}</dd>
            {typeof s.estimatedBytes === "number" ? (
              <>
                <dt className="text-muted-foreground">{t("misc.estimate")}</dt>
                <dd>
                  {fmt.bytes(s.estimatedBytes)}{" "}
                  {typeof s.estimatedVersions === "number" ? `| ${fmt.num(s.estimatedVersions)}` : ""}
                </dd>
              </>
            ) : null}
            {p.kind === "sp.version_trim" && !s.estimateAvailable ? (
              <>
                <dt className="text-muted-foreground">{t("misc.estimate")}</dt>
                <dd>{t("sp.noAnalysis")}</dd>
              </>
            ) : null}
          </dl>
        </CardBody>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle as="h3">
              {t("ops.candidates")} ({p.candidates.length})
            </CardTitle>
          </CardHeader>
          <CardBody>
            <ul className="max-h-80 space-y-1 overflow-auto text-sm">
              {p.candidates.map((c, i) => (
                <li
                  key={i}
                  className="flex flex-wrap justify-between gap-2 border-b border-border py-1 last:border-0"
                >
                  <span className="break-all">{label(c)}</span>
                  <span className="text-xs text-muted-foreground">
                    {c.stage ? tx(`val.${c.stage}`) : ""}{" "}
                    {typeof c.size === "number" ? fmt.bytes(c.size) : ""}{" "}
                    {Array.isArray(c.removeSkuIds) && c.removeSkuIds.length
                      ? `-${c.removeSkuIds.length}`
                      : ""}{" "}
                    {Array.isArray(c.addSkuIds) && c.addSkuIds.length ? `+${c.addSkuIds.length}` : ""}
                  </span>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle as="h3">
              {t("ops.exclusions")} ({p.exclusions.length})
            </CardTitle>
          </CardHeader>
          <CardBody>
            <ul className="max-h-80 space-y-1 overflow-auto text-sm">
              {p.exclusions.map((x, i) => (
                <li
                  key={i}
                  className="flex flex-wrap justify-between gap-2 border-b border-border py-1 last:border-0"
                >
                  <span className="break-all">{label(x)}</span>
                  <Badge>
                    <AlertTriangle aria-hidden />
                    {tx(`ex.${x.reason}`)}
                  </Badge>
                </li>
              ))}
              {!p.exclusions.length ? <li className="text-muted-foreground">{t("misc.none")}</li> : null}
            </ul>
          </CardBody>
        </Card>
      </div>
      {p.status === "ready" ? (
        <Card>
          <CardBody className="space-y-4">
            {!canApprove ? (
              <Alert tone="info">{t("err.forbidden")}</Alert>
            ) : !reauthed ? (
              <ReauthPanel
                kind={identityKind}
                entraStepUpAvailable={entraStepUpAvailable}
                returnTo={`/w/${workspaceId}/operations/${p.id}`}
                onDone={() => setReauthed(true)}
              />
            ) : (
              <>
                <Checkbox
                  label={t("ops.confirmLabel")}
                  checked={confirmed}
                  onChange={(e) => setConfirmed(e.target.checked)}
                />
                {error ? (
                  <Alert tone="danger" live>
                    {errText(error)}
                  </Alert>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  <Button
                    variant={p.permanent ? "danger" : "primary"}
                    disabled={!confirmed || busy}
                    onClick={async () => {
                      setBusy(true);
                      const r = await api<{ jobId: string }>(
                        `/api/w/${workspaceId}/previews/${p.id}/approve`,
                        { body: { previewHash: p.hash, confirm: true } },
                      );
                      setBusy(false);
                      if (!r.ok) {
                        if (r.error.code === "reauth_required") setReauthed(false);
                        return setError(r.error);
                      }
                      announce(t("ops.approved"));
                      router.push(`/w/${workspaceId}/jobs/${r.data.jobId}`);
                    }}
                  >
                    {t("ops.approve")}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={async () => {
                      const r = await api(`/api/w/${workspaceId}/previews/${p.id}/reject`, {
                        method: "POST",
                      });
                      if (!r.ok) return setError(r.error);
                      announce(t("ops.rejected"));
                      router.refresh();
                    }}
                  >
                    {t("ops.reject")}
                  </Button>
                </div>
              </>
            )}
          </CardBody>
        </Card>
      ) : null}
    </div>
  );
}
