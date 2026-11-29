import { GraphError } from "../graph";

/**
 * Allowlist for the operator-selected deep scans (file versions, experimental recycle bin).
 *
 * Every request of these scans is a GET built here or a server-supplied @odata.nextLink that must
 * match the same pattern for the same identifiers. Nothing else can be requested through this
 * path: no /content (file bytes), no restoreVersion, no recycle bin restore or delete, no other
 * host and no other API version. Identifiers are validated before they are placed in a path.
 *
 * Documented endpoints (Microsoft Graph):
 *  - v1.0  GET /sites/{site-id}/drives                     (List available drives)
 *  - v1.0  GET /drives/{drive-id}/root/delta               (driveItem: delta)
 *  - v1.0  GET /drives/{drive-id}/items/{item-id}/versions (List versions of a driveItem)
 *  - beta  GET /sites/{site-id}/recycleBin/items           (List recycleBinItems; beta only)
 */

const ORIGIN = "https://graph.microsoft.com";
/** Graph site id: "{hostname},{site collection GUID},{web GUID}". */
export const SITE_ID =
  /^[A-Za-z0-9.-]{1,253},[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12},[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Drive and item ids are opaque; Graph uses URL-safe characters. */
const OPAQUE = /^[A-Za-z0-9!_-]{1,200}$/;

export type ReadPath =
  | { kind: "drives"; siteId: string }
  | { kind: "delta"; driveId: string }
  | { kind: "versions"; driveId: string; itemId: string }
  | { kind: "recycle"; siteId: string };

const PATTERNS: Array<{ re: RegExp; kind: ReadPath["kind"]; version: "v1.0" | "beta" }> = [
  { re: /^\/v1\.0\/sites\/([^/]+)\/drives$/, kind: "drives", version: "v1.0" },
  { re: /^\/v1\.0\/drives\/([^/]+)\/root\/delta$/, kind: "delta", version: "v1.0" },
  { re: /^\/v1\.0\/drives\/([^/]+)\/items\/([^/]+)\/versions$/, kind: "versions", version: "v1.0" },
  { re: /^\/beta\/sites\/([^/]+)\/recycleBin\/items$/, kind: "recycle", version: "beta" },
];

function bad(reason: string): never {
  throw new GraphError(0, "read_path_rejected", reason);
}

function checkId(v: string, re: RegExp) {
  if (!re.test(v)) bad("invalid_identifier");
  return v;
}

function sameResource(a: ReadPath, b: ReadPath): boolean {
  if (a.kind !== b.kind) return false;
  const x = a as Record<string, string>;
  const y = b as Record<string, string>;
  return ["siteId", "driveId", "itemId"].every((k) => x[k] === y[k]);
}

/** Builds the URL for one allowed read. Throws for invalid identifiers. */
export function readUrl(p: ReadPath, query: string): string {
  const q = query ? `?${query}` : "";
  switch (p.kind) {
    case "drives":
      return `${ORIGIN}/v1.0/sites/${checkId(p.siteId, SITE_ID)}/drives${q}`;
    case "delta":
      return `${ORIGIN}/v1.0/drives/${checkId(p.driveId, OPAQUE)}/root/delta${q}`;
    case "versions":
      return `${ORIGIN}/v1.0/drives/${checkId(p.driveId, OPAQUE)}/items/${checkId(p.itemId, OPAQUE)}/versions${q}`;
    case "recycle":
      return `${ORIGIN}/beta/sites/${checkId(p.siteId, SITE_ID)}/recycleBin/items${q}`;
  }
}

/**
 * Validates a URL (built here or returned as @odata.nextLink) against the allowlist and, when
 * `expected` is given, that it addresses the same resource. Returns the parsed path.
 */
export function assertReadUrl(url: string, expected?: ReadPath): ReadPath {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return bad("invalid_url");
  }
  if (u.origin !== ORIGIN || u.username || u.password || u.hash) bad("untrusted_host");
  const path = decodeURIComponent(u.pathname);
  for (const pat of PATTERNS) {
    const m = pat.re.exec(path);
    if (!m) continue;
    let p: ReadPath;
    if (pat.kind === "drives") p = { kind: "drives", siteId: checkId(m[1]!, SITE_ID) };
    else if (pat.kind === "delta") p = { kind: "delta", driveId: checkId(m[1]!, OPAQUE) };
    else if (pat.kind === "versions")
      p = { kind: "versions", driveId: checkId(m[1]!, OPAQUE), itemId: checkId(m[2]!, OPAQUE) };
    else p = { kind: "recycle", siteId: checkId(m[1]!, SITE_ID) };
    if (expected && !sameResource(p, expected)) bad("resource_mismatch");
    return p;
  }
  return bad("path_not_allowed");
}
