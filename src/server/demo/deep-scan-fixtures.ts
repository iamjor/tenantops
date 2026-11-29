/**
 * Synthetic responses for the deep scans (document libraries, drive delta, file versions and the
 * beta site recycle bin), shaped after the Microsoft Graph documentation. Deterministic per site so
 * tests and the demo workspace see the same data. No content, no download URLs.
 */

const iso = (daysAgo: number) => new Date(Date.UTC(2026, 10, 20) - daysAgo * 86_400_000).toISOString();

/** Site index from a Graph site id "{host},{collection GUID},{web GUID}" of the demo dataset. */
function siteIndex(siteId: string): number | null {
  const m = /,[0-9a-f]{8}-0000-4000-8000-([0-9a-f]{12}),/i.exec(siteId);
  return m ? parseInt(m[1]!, 16) : null;
}

export function demoDrives(siteId: string) {
  const i = siteIndex(siteId);
  if (i === null) return null;
  return [
    {
      id: `b!demo-${i}-docs`,
      name: "Documents",
      driveType: "documentLibrary",
      createdDateTime: iso(400),
      lastModifiedDateTime: iso(i),
      quota: { used: 1_000_000 * i, total: 27_487_790_694_400, deleted: 2048 * i, state: "normal" },
    },
    {
      id: `b!demo-${i}-assets`,
      name: "Site Assets",
      driveType: "documentLibrary",
      createdDateTime: iso(400),
      lastModifiedDateTime: iso(i + 3),
      quota: { used: 1_000_000 * i, total: 27_487_790_694_400, deleted: 0, state: "normal" },
    },
  ];
}

/** Drive delta items: folders, nested files and one deleted tombstone (which is not a file). */
export function demoDeltaItems(driveId: string) {
  const m = /^b!demo-(\d+)-(docs|assets)$/.exec(driveId);
  if (!m) return null;
  const site = Number(m[1]);
  const lib = m[2]!;
  const count = lib === "docs" ? 12 : 3;
  const root = `/drives/${driveId}/root:`;
  const items: Record<string, unknown>[] = [
    {
      id: `01F${site}${lib.toUpperCase()}ROOT`,
      name: "root",
      folder: { childCount: 2 },
      parentReference: { path: "/drive/root:" },
    },
    {
      id: `01F${site}${lib.toUpperCase()}A`,
      name: "Reports",
      folder: { childCount: 4 },
      parentReference: { path: root },
    },
  ];
  for (let n = 1; n <= count; n++) {
    const nested = n % 3 === 0 ? "/Reports/2025" : n % 2 === 0 ? "/Reports" : "";
    items.push({
      id: `01I${site}${lib.toUpperCase()}${n}`,
      name: `Synthetic file ${n}.docx`,
      size: 10_000 * n,
      file: { mimeType: "application/octet-stream" },
      parentReference: { path: `${root}${nested}` },
      lastModifiedDateTime: iso(n),
      // One file without publication evidence: its current version stays unknown.
      ...(n === 2 ? {} : { publication: { level: "published", versionId: `${n % 4 === 0 ? 1 : 3}.0` } }),
    });
  }
  items.push({
    id: `01I${site}${lib.toUpperCase()}GONE`,
    name: "Removed.docx",
    deleted: { state: "deleted" },
  });
  return items;
}

/** Versions newest first, as documented. File 5 of each library has many versions (paged). */
export function demoVersions(itemId: string) {
  const m = /^01I(\d+)(DOCS|ASSETS)(\d+)$/.exec(itemId);
  if (!m) return null;
  const n = Number(m[3]);
  const total = n === 5 ? 12 : n % 4 === 0 ? 1 : 3;
  return Array.from({ length: total }, (_, k) => {
    const label = total - k;
    return {
      id: `${label}.0`,
      lastModifiedDateTime: iso(n + k * 7),
      size: 10_000 * n - k * 500,
    };
  });
}

/** Beta recycle bin items. Site 5 (Archive 2019) has none; recycleBinItem documents no stage. */
export function demoRecycleItems(siteId: string) {
  const i = siteIndex(siteId);
  if (i === null) return null;
  if (i === 5) return [];
  return Array.from({ length: 3 + (i % 3) }, (_, k) => ({
    id: `rb-${i}-${k + 1}`,
    name: `Deleted synthetic file ${k + 1}.xlsx`,
    size: 2_048 * (k + 1),
    deletedDateTime: iso(k + 2),
    deletedFromLocation: `sites/demo-${i}/Shared Documents`,
  }));
}
