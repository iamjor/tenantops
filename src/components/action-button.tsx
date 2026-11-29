"use client";
import * as React from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Alert } from "@/components/ui/alert";
import { useI18n } from "@/components/providers";
import { useErrorText } from "@/components/error-text";
import { api } from "@/lib/api-client";
import type { MessageKey } from "@/lib/i18n";

/** Posts to an API endpoint and reports the server-acknowledged result (never optimistic success). */
export function ActionButton({
  path,
  body,
  label,
  success,
  workspaceId,
  variant = "secondary",
  size = "sm",
  icon,
  refresh,
}: {
  path: string;
  body?: unknown;
  label: MessageKey;
  success?: MessageKey;
  workspaceId?: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  icon?: React.ReactNode;
  refresh?: boolean;
}) {
  const { t, announce } = useI18n();
  const errText = useErrorText();
  const router = useRouter();
  const [busy, setBusy] = React.useState(false);
  const [msg, setMsg] = React.useState<{ ok: boolean; text: string; jobId?: string } | null>(null);
  return (
    <div className="flex flex-col items-start gap-2">
      <Button
        variant={variant}
        size={size}
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          const r = await api<{ jobId?: string; jobIds?: string[] }>(path, {
            method: "POST",
            body: body ?? {},
          });
          setBusy(false);
          if (r.ok) {
            const text = t(success ?? "dash.queued");
            setMsg({ ok: true, text, jobId: r.data.jobId ?? r.data.jobIds?.[r.data.jobIds.length - 1] });
            announce(text);
            if (refresh) router.refresh();
          } else setMsg({ ok: false, text: errText(r.error) ?? "" });
        }}
      >
        {icon}
        {t(label)}
      </Button>
      {msg ? (
        <Alert tone={msg.ok ? "success" : "danger"} live>
          {msg.text}{" "}
          {msg.ok && msg.jobId && workspaceId ? (
            <Link href={`/w/${workspaceId}/jobs/${msg.jobId}`} className="font-medium">
              {t("ops.viewJob")}
            </Link>
          ) : null}
        </Alert>
      ) : null}
    </div>
  );
}
