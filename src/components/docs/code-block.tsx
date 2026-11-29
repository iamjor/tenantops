"use client";
import * as React from "react";
import { Check, Copy } from "lucide-react";
import { useI18n } from "@/components/providers";

/** Fenced code with a language label and a copy button. The code is rendered as text. */
export function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = React.useState(false);
  return (
    <div className="overflow-hidden rounded-md border border-border bg-surface-muted">
      <div className="flex items-center justify-between border-b border-border px-3 py-1 text-xs text-muted-foreground">
        <span className="font-mono">{lang || t("docs.code")}</span>
        <button
          type="button"
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-surface hover:text-foreground"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(code);
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            } catch {
              setCopied(false);
            }
          }}
          aria-label={copied ? t("action.copied") : t("docs.copyCode")}
        >
          {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
          <span aria-live="polite">{copied ? t("action.copied") : t("action.copy")}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3 text-xs leading-5" tabIndex={0}>
        <code>{code}</code>
      </pre>
    </div>
  );
}
