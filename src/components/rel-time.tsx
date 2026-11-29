"use client";
import { useFormat } from "@/components/format";

export function RelTime({ iso }: { iso: string | null | undefined }) {
  const f = useFormat();
  if (!iso) return <span>-</span>;
  return (
    <time dateTime={iso} title={f.dt(iso)} className="whitespace-nowrap text-muted-foreground">
      {f.rel(iso)}
    </time>
  );
}
