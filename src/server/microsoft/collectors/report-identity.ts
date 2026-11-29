import type { InventoryRecord } from "../../inventory/store";

/**
 * Identity handling for Microsoft 365 usage report rows (CSV from /reports/*).
 *
 * The tenant report privacy setting can conceal names and URLs. A concealed column is blank or
 * holds a placeholder, so it must never be used as a persistent key: several rows would collapse
 * into one inventory record and the survivor would look like a complete report. Rows are keyed
 * only by an identifier Microsoft supplies per entity (for example the site collection GUID in
 * "Site Id"). Rows without a usable key are not persisted and are counted. Rows that share a key
 * are kept once when they are identical; conflicting rows for one key are all excluded, because
 * neither can be trusted as the record for that entity. Row order and content hashes are never
 * used as identity.
 *
 * Identifier policy (Microsoft documents the report columns but not the identifier format or how
 * the privacy setting changes it): a GUID is canonicalized; any other non-blank value without
 * whitespace or control characters is accepted as an opaque report key, namespaced "opaque:" so it
 * can never be mistaken for, or joined to, a Graph site or group id. Blank values and explicit
 * placeholders (nil GUID, "-", "n/a", "null", "none", "unknown") are rejected. Header names are
 * matched after removing a BOM and zero-width characters, trimming, collapsing whitespace and
 * ignoring case. Diagnostics count each rejection reason; raw identifiers are never reported.
 */

export type ReportIdentityCounts = {
  /** CSV data rows read. */
  rowsRead: number;
  /** Distinct records handed to persistence. */
  recordsEmitted: number;
  /** Rows without a usable identifier (not persisted). */
  unidentifiedRows: number;
  /** Extra copies of an identical row for the same key (one copy kept). */
  duplicateRows: number;
  /** Rows excluded because their key had conflicting values. */
  ambiguousRows: number;
  /** Rejection reasons (all rows of a report without the id column count as missing header). */
  missingHeaderRows: number;
  blankIdRows: number;
  placeholderIdRows: number;
  invalidIdRows: number;
  /** Accepted keys by format. */
  guidIdRows: number;
  opaqueIdRows: number;
  /** Placeholder subtypes (which rule matched; the value itself is never reported). */
  placeholderNilGuidRows: number;
  placeholderZeroRows: number;
  placeholderTokenRows: number;
  /** Bounded value-shape and length buckets of rejected identifiers, and how many were distinct. */
  rejectedShapes: Record<string, number>;
  rejectedLengths: Record<string, number>;
  rejectedDistinct: "none" | "1" | "2-10" | "11-100" | "101+";
};

/** A report row kept without entity identity (see report_rows). */
export type AnonymousReportRow = { reason: string; data: Record<string, unknown> };

/** Result of classifying one report identifier. */
export type ReportKey =
  | { key: string; format: "guid" | "opaque" }
  | {
      reject: "missing_header" | "blank" | "placeholder" | "invalid";
      subtype?: "nil_guid" | "zero_digits" | "listed_token";
      /** In memory only, for distinctness and shape buckets; never stored or reported. */
      value?: string;
    };

/** Closed-set shape of an identifier value. */
export function valueShape(v: string): string {
  if (/^\{?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\}?$/i.test(v)) return "guid_shape";
  if (/^\d+$/.test(v)) return "digits";
  if (/^[0-9a-f]+$/i.test(v)) return "hex";
  if (/^[A-Za-z0-9]+$/.test(v)) return "alphanumeric";
  return "other";
}

/** Closed-set length bucket of an identifier value. */
export function lengthBucket(n: number): string {
  return n === 0 ? "0" : n <= 8 ? "1-8" : n <= 36 ? "9-36" : n <= 64 ? "37-64" : "65+";
}

const PLACEHOLDERS = new Set(["-", "--", "n/a", "na", "null", "none", "(none)", "unknown", "0"]);
const INVISIBLE = /[\uFEFF\u200B-\u200D\u2060]/g;

/** Canonical header name: no BOM or zero-width characters, trimmed, single spaces, lower case. */
export function normalizeHeader(h: string): string {
  return h.replace(INVISIBLE, "").trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Re-keys parsed CSV rows by normalized header and reports whether the identifier column exists.
 * Values are unchanged except for invisible characters around them.
 */
export function normalizeReport(rows: Record<string, string>[], idHeader: string) {
  const want = normalizeHeader(idHeader);
  const out = rows.map((r) => {
    const o: Record<string, string> = {};
    for (const [k, v] of Object.entries(r)) o[normalizeHeader(k)] = (v ?? "").replace(INVISIBLE, "");
    return o;
  });
  const hasId = out.length === 0 || Object.prototype.hasOwnProperty.call(out[0], want);
  return { rows: out, hasId, col: (row: Record<string, string>, h: string) => row[normalizeHeader(h)] };
}

/** Classifies a report identifier (see the module comment). */
export function reportKey(raw: string | undefined): ReportKey {
  if (raw === undefined) return { reject: "missing_header" };
  const v = raw.trim().replace(/^"|"$/g, "");
  if (!v) return { reject: "blank", value: "" };
  const g = v.replace(/^\{|\}$/g, "");
  if (GUID.test(g))
    return g.toLowerCase() === NIL
      ? { reject: "placeholder", subtype: "nil_guid", value: v }
      : { key: g.toLowerCase(), format: "guid" };
  if (PLACEHOLDERS.has(v.toLowerCase())) return { reject: "placeholder", subtype: "listed_token", value: v };
  if (/^0+$/.test(v.replace(/-/g, ""))) return { reject: "placeholder", subtype: "zero_digits", value: v };
  if (/[\s\u0000-\u001f\u007f]/.test(v) || v.length > 200) return { reject: "invalid", value: v };
  return { key: `opaque:${v}`, format: "opaque" };
}

export type ReportIdentityResult = {
  records: InventoryRecord[];
  counts: ReportIdentityCounts;
  /** Rows without a usable or unique key, with their metrics (snapshot-scoped report view). */
  anonymous: AnonymousReportRow[];
  /** True when every row was represented by exactly one trustworthy record. */
  complete: boolean;
};

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NIL = "00000000-0000-0000-0000-000000000000";
/** Keys are stored in a 400-character column; longer keys could collide after truncation. */
const MAX_KEY = 390;

/** A non-nil GUID in canonical lower case, or null. */
export function reportGuid(v: string | undefined | null): string | null {
  const s = (v ?? "").trim().replace(/^\{|\}$/g, "");
  if (!GUID.test(s)) return null;
  const g = s.toLowerCase();
  return g === NIL ? null : g;
}

/**
 * A usable absolute https URL, or null for blank, placeholder or concealed values. Concealed
 * values are never decoded or reconstructed.
 */
export function reportUrl(v: string | undefined | null): string | null {
  const s = (v ?? "").trim();
  if (!s || s.length > MAX_KEY || /\s/.test(s)) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" || !u.hostname.includes(".") || u.username || u.password) return null;
    return s;
  } catch {
    return null;
  }
}

function stable(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
    .join(",")}}`;
}

/**
 * Maps report rows to records. `key` returns the entity key or null when the row has no usable
 * identifier; `data` maps the row to stored fields.
 */
export function reportRecords(
  rows: Record<string, string>[],
  key: (row: Record<string, string>) => string | null | ReportKey,
  data: (row: Record<string, string>) => Record<string, unknown>,
): ReportIdentityResult {
  const counts: ReportIdentityCounts = {
    rowsRead: rows.length,
    recordsEmitted: 0,
    unidentifiedRows: 0,
    duplicateRows: 0,
    ambiguousRows: 0,
    missingHeaderRows: 0,
    blankIdRows: 0,
    placeholderIdRows: 0,
    invalidIdRows: 0,
    guidIdRows: 0,
    opaqueIdRows: 0,
    placeholderNilGuidRows: 0,
    placeholderZeroRows: 0,
    placeholderTokenRows: 0,
    rejectedShapes: {},
    rejectedLengths: {},
    rejectedDistinct: "none",
  };
  const SUBTYPE = {
    nil_guid: "placeholderNilGuidRows",
    zero_digits: "placeholderZeroRows",
    listed_token: "placeholderTokenRows",
  } as const;
  const distinct = new Set<string>();
  const anonymous: AnonymousReportRow[] = [];
  const REJECT = {
    missing_header: "missingHeaderRows",
    blank: "blankIdRows",
    placeholder: "placeholderIdRows",
    invalid: "invalidIdRows",
  } as const;
  const groups = new Map<
    string,
    {
      data: Record<string, unknown>;
      sig: string;
      rows: number;
      conflict: boolean;
      all: Record<string, unknown>[];
    }
  >();
  for (const row of rows) {
    const r = key(row);
    let k: string | null;
    if (r === null || typeof r === "string") k = r;
    else if ("reject" in r) {
      counts[REJECT[r.reject]]++;
      if (r.subtype) counts[SUBTYPE[r.subtype]]++;
      if (r.value !== undefined) {
        if (distinct.size <= 101) distinct.add(r.value);
        const shape = r.value ? valueShape(r.value) : "empty";
        counts.rejectedShapes[shape] = (counts.rejectedShapes[shape] ?? 0) + 1;
        const len = lengthBucket(r.value.length);
        counts.rejectedLengths[len] = (counts.rejectedLengths[len] ?? 0) + 1;
      }
      anonymous.push({ reason: r.subtype ?? r.reject, data: data(row) });
      k = null;
    } else {
      k = r.key;
      counts[r.format === "guid" ? "guidIdRows" : "opaqueIdRows"]++;
    }
    if (!k || k.length > MAX_KEY) {
      counts.unidentifiedRows++;
      if (k) anonymous.push({ reason: "invalid", data: data(row) });
      continue;
    }
    const d = data(row);
    const sig = stable(d);
    const g = groups.get(k);
    if (!g) groups.set(k, { data: d, sig, rows: 1, conflict: false, all: [d] });
    else {
      g.rows++;
      g.all.push(d);
      if (g.sig !== sig) g.conflict = true;
    }
  }
  const n = distinct.size;
  counts.rejectedDistinct =
    n === 0 ? "none" : n === 1 ? "1" : n <= 10 ? "2-10" : n <= 100 ? "11-100" : "101+";
  const records: InventoryRecord[] = [];
  for (const [externalId, g] of groups) {
    if (g.conflict) {
      counts.ambiguousRows += g.rows;
      // Conflicting rows keep their multiplicity in the report view; none becomes the entity.
      for (const d of g.all) anonymous.push({ reason: "ambiguous", data: d });
      continue;
    }
    counts.duplicateRows += g.rows - 1;
    records.push({ externalId, data: g.data });
  }
  counts.recordsEmitted = records.length;
  return {
    records,
    counts,
    anonymous,
    complete: counts.unidentifiedRows === 0 && counts.ambiguousRows === 0,
  };
}
