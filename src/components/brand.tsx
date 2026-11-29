import { cn } from "@/lib/utils";
import { APP_NAME } from "@/lib/version";
import { BRAND_RECTS, BRAND_VIEWBOX } from "@/lib/brand-mark";

/**
 * TenantOps product mark (geometry in src/lib/brand-mark.ts). Theme-aware through the
 * --brand-spine and --brand-arm tokens. Decorative by default: it always sits next to the visible
 * "TenantOps" wordmark, so announcing it as well would duplicate the name for screen readers.
 */
export function BrandMark({ className, title }: { className?: string; title?: string }) {
  return (
    <svg
      viewBox={BRAND_VIEWBOX}
      data-brand="mark"
      className={cn("size-7 shrink-0", className)}
      role={title ? "img" : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
      focusable="false"
    >
      {BRAND_RECTS.map((r, i) => (
        <rect
          key={i}
          x={r.x}
          y={r.y}
          width={r.w}
          height={r.h}
          rx={r.rx || undefined}
          fill={r.part === "spine" ? "var(--brand-spine)" : "var(--brand-arm)"}
        />
      ))}
    </svg>
  );
}

export function BrandName({ className }: { className?: string }) {
  return <span className={cn("text-base font-semibold tracking-tight", className)}>{APP_NAME}</span>;
}

/** Mark plus wordmark as one unit. */
export function BrandLockup({ className, markClassName }: { className?: string; markClassName?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <BrandMark className={markClassName} />
      <BrandName />
    </span>
  );
}
