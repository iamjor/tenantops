/**
 * Time zone helpers built on Intl only. Tasks store UTC instants (timed) or plain calendar dates
 * (all-day). Local wall-clock input is converted with explicit handling of DST transitions:
 *  - a non-existent local time (spring-forward gap) is rejected with "nonexistent_local_time"
 *  - an ambiguous local time (fall-back overlap) resolves to the earlier instant
 */

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function partsInZone(instant: number, tz: string) {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(instant)).map((x) => [x.type, x.value]));
  return { y: +p.year!, mo: +p.month!, d: +p.day!, h: +p.hour!, mi: +p.minute!, s: +p.second! };
}

/** Offset (ms) of the zone from UTC at the given instant. */
export function zoneOffsetMs(instant: number, tz: string): number {
  const p = partsInZone(instant, tz);
  const asUtc = Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s);
  return asUtc - Math.floor(instant / 1000) * 1000;
}

export class LocalTimeError extends Error {}

/** Converts local wall-clock date ("YYYY-MM-DD") and time ("HH:MM") in `tz` to a UTC Date. */
export function zonedToUtc(date: string, time: string, tz: string): Date {
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const tm = /^(\d{2}):(\d{2})$/.exec(time);
  if (!dm || !tm) throw new LocalTimeError("invalid_local_time");
  const [y, mo, d, h, mi] = [+dm[1]!, +dm[2]!, +dm[3]!, +tm[1]!, +tm[2]!];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59)
    throw new LocalTimeError("invalid_local_time");
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  // Candidate instants using offsets just before and after the wall time.
  const candidates = new Set<number>();
  for (const probe of [wall - 36e5 * 14, wall, wall + 36e5 * 14])
    candidates.add(wall - zoneOffsetMs(probe, tz));
  const matches = [...candidates]
    .filter((inst) => {
      const p = partsInZone(inst, tz);
      return p.y === y && p.mo === mo && p.d === d && p.h === h && p.mi === mi;
    })
    .sort((a, b) => a - b);
  if (matches.length === 0) throw new LocalTimeError("nonexistent_local_time");
  return new Date(matches[0]!);
}

/** Calendar date (YYYY-MM-DD) of an instant in a zone. */
export function dateInZone(instant: Date, tz: string): string {
  const p = partsInZone(instant.getTime(), tz);
  return `${p.y}-${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

export function timeInZone(instant: Date, tz: string): string {
  const p = partsInZone(instant.getTime(), tz);
  return `${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}`;
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}

export function formatDateTime(instant: Date | string, locale: string, tz: string): string {
  return new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: tz,
  }).format(new Date(instant));
}

export function formatDate(date: string, locale: string): string {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  return new Intl.DateTimeFormat(locale === "de" ? "de-DE" : "en-GB", {
    dateStyle: "medium",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

export function formatNumber(n: number, locale: string, opts?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale === "de" ? "de-DE" : "en-GB", opts).format(n);
}

export function formatBytes(n: number | null | undefined, locale: string): string {
  if (n == null || !Number.isFinite(n)) return "-";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let v = n;
  let i = 0;
  while (Math.abs(v) >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${formatNumber(v, locale, { maximumFractionDigits: i === 0 ? 0 : 1 })} ${units[i]}`;
}
