import Link from "next/link";
import { requireViewer, pageWorkspace, viewerPrefs } from "@/server/web/viewer";
import { listInventory } from "@/server/inventory/store";
import { translate } from "@/lib/i18n";
import { PageHeader } from "@/components/page-header";
import { Card, CardBody, CardHeader, CardTitle } from "@/components/ui/card";

export const metadata = { title: "Search" };

const SOURCES: Array<{ source: string; href: string; field: string }> = [
  { source: "m365.users", href: "users", field: "displayName" },
  { source: "sharepoint.storage", href: "sharepoint", field: "title" },
  { source: "intune.managed_devices", href: "devices", field: "deviceName" },
  { source: "groups.groups", href: "groups", field: "displayName" },
  { source: "apps.applications", href: "apps", field: "displayName" },
  { source: "exchange.shared_mailboxes", href: "mailboxes", field: "displayName" },
];

export default async function SearchPage({
  params,
  searchParams,
}: {
  params: Promise<{ ws: string }>;
  searchParams: Promise<{ q?: string }>;
}) {
  const { ws } = await params;
  const { q = "" } = await searchParams;
  const actor = await requireViewer();
  const access = await pageWorkspace(actor, ws);
  const { locale } = await viewerPrefs();
  const term = q.trim().slice(0, 100);
  const results =
    term.length >= 2 && access.capabilities.has("tenant.read")
      ? await Promise.all(
          SOURCES.map(async (s) => ({
            ...s,
            r: await listInventory(actor, ws, s.source, { q: term, pageSize: 8 }).catch(() => null),
          })),
        )
      : [];
  return (
    <>
      <PageHeader title={`${translate(locale, "action.search")}: ${term}`} />
      <div className="grid gap-4 md:grid-cols-2">
        {results
          .filter((x) => x.r && x.r.total > 0)
          .map((x) => (
            <Card key={x.source}>
              <CardHeader>
                <CardTitle>
                  {translate(locale, `src.${x.source}`)} ({x.r!.total})
                </CardTitle>
                <Link href={`/w/${ws}/${x.href}`} className="text-sm">
                  {translate(locale, "dash.viewAll")}
                </Link>
              </CardHeader>
              <CardBody>
                <ul className="space-y-1 text-sm">
                  {x.r!.items.map((i) => (
                    <li key={i.externalId}>{String(i.data[x.field] ?? i.externalId)}</li>
                  ))}
                </ul>
              </CardBody>
            </Card>
          ))}
        {!results.some((x) => x.r && x.r.total > 0) ? (
          <p className="text-sm text-muted-foreground">{translate(locale, "table.empty")}</p>
        ) : null}
      </div>
    </>
  );
}
