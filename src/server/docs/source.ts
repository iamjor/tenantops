import "server-only";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ALL_DOCS, canRead, type DocPage } from "./manifest";
import { headingsOf, plainText } from "@/lib/markdown-model";

// Runtime read of shipped docs; excluded from build tracing so the project tree is not copied.
const DOCS_DIR = process.env.TENANTOPS_DOCS_DIR ?? join(/*turbopackIgnore: true*/ process.cwd(), "docs");

/** Reads one manifest page. The file name always comes from the manifest, never from the request. */
export async function readDoc(doc: DocPage): Promise<string | null> {
  return readFile(join(DOCS_DIR, doc.file), "utf8").catch(() => null);
}

type Indexed = { doc: DocPage; sections: Array<{ heading: string; anchor: string; text: string }> };
let cache: { at: number; items: Indexed[] } | null = null;
const TTL_MS = 60_000;

async function index(): Promise<Indexed[]> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache.items;
  const items: Indexed[] = [];
  for (const doc of ALL_DOCS) {
    const src = await readDoc(doc);
    if (!src) continue;
    // Split by headings so a hit can link to the nearest section.
    const lines = src.replace(/\r/g, "").split("\n");
    const sections: Indexed["sections"] = [];
    let heading = doc.title;
    let anchor = "";
    let buf: string[] = [];
    const flush = () => {
      if (buf.length) sections.push({ heading, anchor, text: plainText(buf.join("\n")) });
      buf = [];
    };
    const ids = headingsOf(src);
    let h = 0;
    let inFence = false;
    for (const line of lines) {
      if (line.startsWith("```")) inFence = !inFence;
      if (!inFence && /^#{1,4}\s+/.test(line)) {
        flush();
        const found = ids[h++];
        heading = found?.text ?? heading;
        anchor = found?.id ?? "";
        continue;
      }
      buf.push(line);
    }
    flush();
    items.push({ doc, sections });
  }
  cache = { at: Date.now(), items };
  return items;
}

export type SearchHit = { slug: string; title: string; heading: string; anchor: string; snippet: string };

/** Case-insensitive term search over titles, headings and text, filtered by audience. */
export async function searchDocs(query: string, isAdmin: boolean, limit = 20): Promise<SearchHit[]> {
  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2)
    .slice(0, 6);
  if (!terms.length) return [];
  const hits: Array<SearchHit & { score: number }> = [];
  for (const it of await index()) {
    if (!canRead(it.doc, isAdmin)) continue;
    for (const s of it.sections) {
      const title = it.doc.title.toLowerCase();
      const heading = s.heading.toLowerCase();
      const text = s.text.toLowerCase();
      let score = 0;
      let all = true;
      for (const t of terms) {
        const inText = text.includes(t);
        const inHeading = heading.includes(t);
        const inTitle = title.includes(t);
        if (!inText && !inHeading && !inTitle) all = false;
        score += (inTitle ? 4 : 0) + (inHeading ? 3 : 0) + (inText ? 1 : 0);
      }
      if (!all || score === 0) continue;
      const at = Math.max(0, text.indexOf(terms[0]!) - 60);
      const snippet =
        (at > 0 ? "..." : "") + s.text.slice(at, at + 180).trim() + (s.text.length > at + 180 ? "..." : "");
      hits.push({
        slug: it.doc.slug,
        title: it.doc.title,
        heading: s.heading,
        anchor: s.anchor,
        snippet,
        score,
      });
    }
  }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ score: _score, ...h }) => h);
}
