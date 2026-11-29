import * as React from "react";
import { AlertTriangle, CheckCircle2, Info, XCircle } from "lucide-react";
import { cn } from "@/lib/utils";

const ICONS = { info: Info, success: CheckCircle2, warning: AlertTriangle, danger: XCircle };
const TONES = {
  info: "border-info/40 bg-info-bg text-foreground",
  success: "border-success/40 bg-success-bg text-foreground",
  warning: "border-warning/40 bg-warning-bg text-foreground",
  danger: "border-danger/40 bg-danger-bg text-foreground",
};

export function Alert({
  tone = "info",
  title,
  children,
  className,
  live,
}: {
  tone?: keyof typeof ICONS;
  title?: React.ReactNode;
  children?: React.ReactNode;
  className?: string;
  live?: boolean;
}) {
  const Icon = ICONS[tone];
  return (
    <div
      role={live ? (tone === "danger" ? "alert" : "status") : undefined}
      className={cn("flex gap-3 rounded-md border px-3 py-2.5 text-sm", TONES[tone], className)}
    >
      <Icon
        aria-hidden
        className={cn(
          "mt-0.5 size-4 shrink-0",
          tone === "info"
            ? "text-info"
            : tone === "success"
              ? "text-success"
              : tone === "warning"
                ? "text-warning"
                : "text-danger",
        )}
      />
      <div className="min-w-0 space-y-1">
        {title ? <p className="font-semibold">{title}</p> : null}
        {children ? <div className="text-foreground/90">{children}</div> : null}
      </div>
    </div>
  );
}
