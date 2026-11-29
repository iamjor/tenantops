/**
 * Markdown block model for the shipped documentation. Produces plain data; rendering happens in
 * React (src/components/markdown.tsx), so raw HTML in a document is shown as text, never injected.
 *
 * Supported: ATX headings (#..####) with GitHub-compatible anchors, paragraphs, nested bullet and
 * numbered lists (indentation), fenced code with a language tag, pipe tables, block quotes and
 * horizontal rules. Inline formatting (code, bold, italic, links) is handled by the renderer.
 */

export type ListItem = { text: string; children: ListBlock | null };
export type ListBlock = { type: "list"; ordered: boolean; start: number; items: ListItem[] };
export type Block =
  | { type: "heading"; level: number; text: string; id: string }
  | { type: "paragraph"; text: string }
  | ListBlock
  | { type: "code"; lang: string; text: string }
  | { type: "table"; head: string[]; rows: string[][] }
  | { type: "quote"; text: string }
  | { type: "hr" };

/** GitHub-style heading anchor: lowercase, punctuation removed, spaces to hyphens. */
export function slugify(text: string): string {
  return stripInline(text)
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Removes inline Markdown markers, keeping the visible text. */
export function stripInline(text: string): string {
  return text
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
}

const LIST_RE = /^(\s*)([-*]|\d+\.)\s+(.*)$/;
const indentOf = (s: string) => s.replace(/\t/g, "    ").length;

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r/g, "").split("\n");
  const blocks: Block[] = [];
  const used = new Map<string, number>();
  const uniqueId = (text: string) => {
    const base = slugify(text) || "section";
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    return n ? `${base}-${n}` : base;
  };
  let i = 0;
  const isTableRow = (l: string | undefined) => Boolean(l && /^\s*\|.*\|\s*$/.test(l));
  const startsBlock = (l: string) =>
    /^(#{1,4}\s|\s*```|\s*>|\s*([-*]|\d+\.)\s)/.test(l) || /^\s*(-{3,}|\*{3,})\s*$/.test(l) || isTableRow(l);

  while (i < lines.length) {
    const line = lines[i]!;
    const fence = /^\s*```\s*([\w-]*)\s*$/.exec(line);
    if (fence) {
      const indent = line.length - line.trimStart().length;
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) {
        const l = lines[i++]!;
        code.push(l.slice(Math.min(indent, l.length - l.trimStart().length)));
      }
      i++;
      blocks.push({ type: "code", lang: fence[1] ?? "", text: code.join("\n") });
      continue;
    }
    const h = /^(#{1,4})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      blocks.push({ type: "heading", level: h[1]!.length, text: h[2]!, id: uniqueId(h[2]!) });
      i++;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push({ type: "hr" });
      i++;
      continue;
    }
    if (isTableRow(line) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? "")) {
      const row = (l: string) =>
        l
          .trim()
          .replace(/^\||\|$/g, "")
          .split(/(?<!\\)\|/)
          .map((c) => c.trim().replace(/\\\|/g, "|"));
      const head = row(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isTableRow(lines[i])) rows.push(row(lines[i++]!));
      blocks.push({ type: "table", head, rows });
      continue;
    }
    if (/^\s*>/.test(line)) {
      const q: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i]!)) q.push(lines[i++]!.replace(/^\s*>\s?/, ""));
      blocks.push({ type: "quote", text: q.join(" ") });
      continue;
    }
    if (LIST_RE.test(line)) {
      const [list, next] = parseList(lines, i);
      blocks.push(list);
      i = next;
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i]!.trim() && !startsBlock(lines[i]!)) para.push(lines[i++]!.trim());
    if (!para.length) {
      // A line that looks like a block start but did not parse as one (for example a lone "|").
      para.push(lines[i++]!.trim());
    }
    blocks.push({ type: "paragraph", text: para.join(" ") });
  }
  return blocks;
}

function parseList(lines: string[], start: number): [ListBlock, number] {
  const first = LIST_RE.exec(lines[start]!)!;
  const base = indentOf(first[1]!);
  const ordered = /\d/.test(first[2]!);
  const list: ListBlock = {
    type: "list",
    ordered,
    start: ordered ? Number.parseInt(first[2]!, 10) : 1,
    items: [],
  };
  let i = start;
  while (i < lines.length) {
    const line = lines[i]!;
    const m = LIST_RE.exec(line);
    if (m && indentOf(m[1]!) === base) {
      if (/\d/.test(m[2]!) !== ordered) break;
      list.items.push({ text: m[3]!, children: null });
      i++;
      continue;
    }
    if (m && indentOf(m[1]!) > base && list.items.length) {
      const [child, next] = parseList(lines, i);
      const last = list.items[list.items.length - 1]!;
      if (last.children) last.children.items.push(...child.items);
      else last.children = child;
      i = next;
      continue;
    }
    // Continuation text indented under the current item.
    if (line.trim() && !m && indentOf(line) > base && list.items.length && !/^\s*```/.test(line)) {
      const last = list.items[list.items.length - 1]!;
      last.text += ` ${line.trim()}`;
      i++;
      continue;
    }
    break;
  }
  return [list, i];
}

export function headingsOf(source: string): Array<{ level: number; text: string; id: string }> {
  return parseBlocks(source)
    .filter((b): b is Extract<Block, { type: "heading" }> => b.type === "heading")
    .map((b) => ({ level: b.level, text: stripInline(b.text), id: b.id }));
}

/** Text for search: inline markers stripped, code fences kept as text. */
export function plainText(source: string): string {
  return stripInline(source.replace(/```[\w-]*\n?/g, " "))
    .replace(/[|#>*]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
