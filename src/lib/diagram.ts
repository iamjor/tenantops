/**
 * Local renderer input for documentation diagrams: a strict subset of Mermaid flowchart syntax.
 *
 * Diagram sources stay valid Mermaid (GitHub renders them natively), while TenantOps renders them
 * itself, without a browser-side Mermaid runtime or any external service. Layout comes from grid
 * hints in Mermaid comments, which Mermaid ignores:
 *
 *   %% @pos <nodeId> <column> <row>
 *
 * Supported: `flowchart LR|TB`, node declarations `id["Label"]` (component), `id[("Label")]`
 * (data store), `id(["Label"])` (person or external system), `subgraph id["Title"]` ... `end`
 * (trust or deployment boundary), edges `a -->|"label"| b` (existing flow) and `a -.->|"label"| b`
 * (planned or optional flow), and `class a,b planned|external`. Write subgraphs as
 * `subgraph id ["Title"]` (with a space), the form Mermaid documents. `<br/>` in labels is a line break.
 *
 * Everything else is rejected, including init directives (`%%{`), `click`, `style`, `linkStyle`,
 * HTML, entities and links. The parser produces data only; rendering builds SVG elements, never
 * raw markup.
 */

export type NodeShape = "box" | "store" | "actor";
export type DiagramNode = {
  id: string;
  label: string[];
  shape: NodeShape;
  classes: Set<string>;
  group: string | null;
  col: number;
  row: number;
};
export type DiagramEdge = { from: string; to: string; label: string[]; dashed: boolean };
export type DiagramGroup = { id: string; title: string; members: string[] };
export type Diagram = {
  direction: "LR" | "TB";
  nodes: Map<string, DiagramNode>;
  edges: DiagramEdge[];
  groups: DiagramGroup[];
};

export class DiagramError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`line ${line}: ${message}`);
  }
}

const ID = "[A-Za-z][A-Za-z0-9_]{0,40}";
const LABEL_SAFE = /^[^<>&{}`\\]*$/;
const ALLOWED_CLASSES = new Set(["planned", "external"]);
const MAX_NODES = 24;
const MAX_LABEL = 60;

function label(raw: string, line: number): string[] {
  const parts = raw.split(/<br\s*\/?>/i).map((s) => s.trim());
  for (const p of parts) {
    if (!LABEL_SAFE.test(p))
      throw new DiagramError("labels may not contain markup or special characters", line);
    if (p.length > MAX_LABEL) throw new DiagramError(`label line longer than ${MAX_LABEL} characters`, line);
    if (/javascript:|https?:/i.test(p)) throw new DiagramError("links are not allowed in labels", line);
  }
  if (parts.length > 4) throw new DiagramError("at most four label lines", line);
  return parts.filter(Boolean);
}

export function parseDiagram(source: string): Diagram {
  const lines = source.replace(/\r/g, "").split("\n");
  let direction: "LR" | "TB" | null = null;
  const nodes = new Map<string, DiagramNode>();
  const edges: DiagramEdge[] = [];
  const groups: DiagramGroup[] = [];
  const positions = new Map<string, { col: number; row: number; line: number }>();
  const classAssignments: Array<{ ids: string[]; cls: string; line: number }> = [];
  let open: DiagramGroup | null = null;

  const nodeRe = new RegExp(`^(${ID})(\\["(.+)"\\]|\\[\\("(.+)"\\)\\]|\\(\\["(.+)"\\]\\))$`);
  const edgeRe = new RegExp(`^(${ID})\\s+(-->|-\\.->)(?:\\|"(.+)"\\|)?\\s+(${ID})$`);

  lines.forEach((rawLine, idx) => {
    const n = idx + 1;
    const line = rawLine.trim();
    if (!line) return;
    if (line.startsWith("%%{")) throw new DiagramError("init directives are not allowed", n);
    const pos = /^%%\s*@pos\s+(\S+)\s+(\d{1,2})\s+(\d{1,2})$/.exec(line);
    if (pos) {
      positions.set(pos[1]!, { col: Number(pos[2]), row: Number(pos[3]), line: n });
      return;
    }
    if (line.startsWith("%%")) return; // plain comment
    if (!direction) {
      const d = /^flowchart\s+(LR|TB)$/.exec(line);
      if (!d) throw new DiagramError('the first statement must be "flowchart LR" or "flowchart TB"', n);
      direction = d[1] as "LR" | "TB";
      return;
    }
    if (/^(click|style|linkStyle|call|href)\b/.test(line) || line.includes(":::"))
      throw new DiagramError("interactive or style directives are not allowed", n);
    if (/^classDef\s+/.test(line)) {
      const name = /^classDef\s+(\w+)\b/.exec(line)?.[1] ?? "";
      if (!ALLOWED_CLASSES.has(name)) throw new DiagramError(`unsupported class "${name}"`, n);
      return; // presentation comes from TenantOps tokens, not from the source
    }
    const cls = /^class\s+([\w,]+)\s+(\w+)$/.exec(line);
    if (cls) {
      if (!ALLOWED_CLASSES.has(cls[2]!)) throw new DiagramError(`unsupported class "${cls[2]}"`, n);
      classAssignments.push({ ids: cls[1]!.split(","), cls: cls[2]!, line: n });
      return;
    }
    const sg = new RegExp(`^subgraph\\s+(${ID})\\s*\\["(.+)"\\]$`).exec(line);
    if (sg) {
      if (open) throw new DiagramError("nested subgraphs are not supported", n);
      open = { id: sg[1]!, title: label(sg[2]!, n).join(" "), members: [] };
      groups.push(open);
      return;
    }
    if (line === "end") {
      if (!open) throw new DiagramError('"end" without subgraph', n);
      open = null;
      return;
    }
    const nm = nodeRe.exec(line);
    if (nm) {
      const id = nm[1]!;
      if (nodes.has(id)) throw new DiagramError(`node "${id}" declared twice`, n);
      const shape: NodeShape = nm[3] !== undefined ? "box" : nm[4] !== undefined ? "store" : "actor";
      const text = nm[3] ?? nm[4] ?? nm[5] ?? "";
      const g = open as DiagramGroup | null;
      nodes.set(id, {
        id,
        label: label(text, n),
        shape,
        classes: new Set(),
        group: g?.id ?? null,
        col: -1,
        row: -1,
      });
      g?.members.push(id);
      return;
    }
    const em = edgeRe.exec(line);
    if (em) {
      edges.push({
        from: em[1]!,
        to: em[4]!,
        dashed: em[2] === "-.->",
        label: em[3] ? label(em[3], n) : [],
      });
      return;
    }
    throw new DiagramError(`unsupported statement "${line.slice(0, 40)}"`, n);
  });

  if (!direction) throw new DiagramError("empty diagram", 1);
  if (open) throw new DiagramError("subgraph is not closed", lines.length);
  if (nodes.size === 0) throw new DiagramError("no nodes", 1);
  if (nodes.size > MAX_NODES) throw new DiagramError(`more than ${MAX_NODES} nodes; split the diagram`, 1);
  for (const e of edges)
    for (const id of [e.from, e.to])
      if (!nodes.has(id)) throw new DiagramError(`edge refers to undeclared node "${id}"`, 1);
  for (const a of classAssignments)
    for (const id of a.ids) {
      const node = nodes.get(id);
      if (!node) throw new DiagramError(`class refers to undeclared node "${id}"`, a.line);
      node.classes.add(a.cls);
    }
  const taken = new Set<string>();
  for (const node of nodes.values()) {
    const p = positions.get(node.id);
    if (!p) throw new DiagramError(`node "${node.id}" has no "%% @pos" layout hint`, 1);
    const key = `${p.col}:${p.row}`;
    if (taken.has(key)) throw new DiagramError(`two nodes share grid cell ${p.col} ${p.row}`, p.line);
    taken.add(key);
    node.col = p.col;
    node.row = p.row;
  }
  for (const id of positions.keys())
    if (!nodes.has(id))
      throw new DiagramError(`layout hint for unknown node "${id}"`, positions.get(id)!.line);
  return { direction, nodes, edges, groups };
}

// ---------------------------------------------------------------------------------------------
// Layout
// ---------------------------------------------------------------------------------------------

export const CELL_W = 250;
export const CELL_H = 124;
export const NODE_W = 196;
const LINE_H = 16;
const PAD = 28;
const GROUP_PAD = 14;
const GROUP_TITLE = 22;

export type Box = { x: number; y: number; w: number; h: number };
export type LegendKey = "box" | "store" | "actor" | "planned" | "boundary" | "dashedFlow";
export const LEGEND_TEXT: Record<LegendKey, string> = {
  box: "Existing component",
  store: "Data store",
  actor: "Person or external system",
  planned: "Planned, not built",
  boundary: "Trust or deployment boundary",
  dashedFlow: "Planned or optional flow",
};
export const legendItemWidth = (k: LegendKey) => LEGEND_TEXT[k].length * 6.4 + 48;
export type PlacedNode = DiagramNode & { box: Box };
export type PlacedEdge = DiagramEdge & { points: Array<[number, number]>; labelAt: [number, number] };
export type PlacedGroup = DiagramGroup & { box: Box };
export type Layout = {
  width: number;
  height: number;
  nodes: PlacedNode[];
  edges: PlacedEdge[];
  groups: PlacedGroup[];
  legend: LegendKey[];
  legendY: number;
};

const boxesIntersect = (a: Box, b: Box) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

const nodeHeight = (n: DiagramNode) =>
  Math.max(44, n.label.length * LINE_H + 24) + (n.shape === "store" ? 10 : 0);

/** Approximate rendered text widths (13 px node text, 11 px flow labels). */
export const nodeTextWidth = (line: string, bold: boolean) => line.length * (bold ? 7.4 : 6.7);
export const labelWidth = (lines: string[]) => Math.max(...lines.map((l) => l.length)) * 6.2 + 12;
export const labelHeight = (lines: string[]) => lines.length * 14 + 4;

const titleBox = (g: { title: string; box: Box }): Box => ({
  x: g.box.x,
  y: g.box.y,
  w: g.title.length * 7 + 24,
  h: GROUP_TITLE,
});

export function layoutDiagram(d: Diagram): Layout {
  const all = [...d.nodes.values()];
  // Unused leading rows or columns would only add empty space.
  const minCol = Math.min(...all.map((n) => n.col));
  const minRow = Math.min(...all.map((n) => n.row));
  const placed: PlacedNode[] = all.map((n) => {
    const h = nodeHeight(n);
    const cx = PAD + GROUP_PAD + (n.col - minCol) * CELL_W + CELL_W / 2;
    const cy = PAD + GROUP_TITLE + GROUP_PAD + (n.row - minRow) * CELL_H + CELL_H / 2;
    return { ...n, box: { x: cx - NODE_W / 2, y: cy - h / 2, w: NODE_W, h } };
  });
  const byId = new Map(placed.map((p) => [p.id, p]));
  const groups: PlacedGroup[] = d.groups
    .filter((g) => g.members.length)
    .map((g) => {
      const boxes = g.members.map((m) => byId.get(m)!.box);
      const x = Math.min(...boxes.map((b) => b.x)) - GROUP_PAD;
      const y = Math.min(...boxes.map((b) => b.y)) - GROUP_PAD - GROUP_TITLE;
      const r = Math.max(...boxes.map((b) => b.x + b.w)) + GROUP_PAD;
      const btm = Math.max(...boxes.map((b) => b.y + b.h)) + GROUP_PAD;
      return { ...g, box: { x, y, w: r - x, h: btm - y } };
    });

  // Parallel edges between the same pair are offset so both stay visible.
  const pairCount = new Map<string, number>();
  const edges: PlacedEdge[] = d.edges.map((e) => {
    const a = byId.get(e.from)!.box;
    const b = byId.get(e.to)!.box;
    const key = [e.from, e.to].sort().join("|");
    const k = pairCount.get(key) ?? 0;
    pairCount.set(key, k + 1);
    const off = k === 0 ? 0 : k % 2 ? 10 : -10;
    const acx = a.x + a.w / 2;
    const acy = a.y + a.h / 2;
    const bcx = b.x + b.w / 2;
    const bcy = b.y + b.h / 2;
    const horizontal = Math.abs(bcx - acx) >= Math.abs(bcy - acy) * (CELL_W / CELL_H) * 0.5;
    let points: Array<[number, number]>;
    if (horizontal) {
      const sx = bcx > acx ? a.x + a.w : a.x;
      const tx = bcx > acx ? b.x : b.x + b.w;
      const sy = acy + off;
      const ty = bcy + off;
      const mx = (sx + tx) / 2;
      points =
        sy === ty
          ? [
              [sx, sy],
              [tx, ty],
            ]
          : [
              [sx, sy],
              [mx, sy],
              [mx, ty],
              [tx, ty],
            ];
    } else {
      const sy = bcy > acy ? a.y + a.h : a.y;
      const ty = bcy > acy ? b.y : b.y + b.h;
      const sx = acx + off;
      const tx = bcx + off;
      const my = (sy + ty) / 2;
      points =
        sx === tx
          ? [
              [sx, sy],
              [tx, ty],
            ]
          : [
              [sx, sy],
              [sx, my],
              [tx, my],
              [tx, ty],
            ];
    }
    const mid = points.length === 2 ? 0 : 1;
    const p = points[mid]!;
    const q = points[mid + 1]!;
    let labelAt: [number, number] = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    // A straight horizontal flow has only the narrow column gap; put its label in the row gap
    // above both boxes instead of over their text.
    if (points.length === 2 && p[1] === q[1] && e.label.length) {
      const lw = labelWidth(e.label);
      const lh = labelHeight(e.label);
      const above = { x: labelAt[0] - lw / 2, y: Math.min(a.y, b.y) - lh - 6, w: lw, h: lh };
      const blocked = groups.some((g) => boxesIntersect(above, titleBox(g)));
      labelAt = blocked
        ? [labelAt[0], Math.max(a.y + a.h, b.y + b.h) + lh / 2 + 6]
        : [labelAt[0], above.y + lh / 2];
    }
    return { ...e, points, labelAt };
  });

  const maxRight = Math.max(...placed.map((n) => n.box.x + n.box.w), ...groups.map((g) => g.box.x + g.box.w));
  const maxBottom = Math.max(
    ...placed.map((n) => n.box.y + n.box.h),
    ...groups.map((g) => g.box.y + g.box.h),
  );
  const legend: Layout["legend"] = [];
  if (placed.some((n) => n.shape === "box" && !n.classes.has("planned"))) legend.push("box");
  if (placed.some((n) => n.shape === "store")) legend.push("store");
  if (placed.some((n) => n.shape === "actor" || n.classes.has("external"))) legend.push("actor");
  if (placed.some((n) => n.classes.has("planned"))) legend.push("planned");
  if (groups.length) legend.push("boundary");
  if (edges.some((e) => e.dashed)) legend.push("dashedFlow");
  const legendY = maxBottom + 26;
  return {
    width: Math.max(maxRight + PAD, 520, legend.reduce((w, k) => w + legendItemWidth(k), 0) + 56),
    height: legendY + 34,
    nodes: placed,
    edges,
    groups,
    legend,
    legendY,
  };
}

/** Plain-language description of every flow, for screen readers and the text alternative. */
export function describeDiagram(d: Diagram): string[] {
  const name = (id: string) => d.nodes.get(id)!.label.join(" ");
  return d.edges.map(
    (e) =>
      `${name(e.from)} to ${name(e.to)}${e.label.length ? `: ${e.label.join(" ")}` : ""}${e.dashed ? " (planned or optional)" : ""}`,
  );
}

/**
 * Readability checks used by tests: no overlapping nodes, no flow crossing another node, node text
 * fits its box, and flow labels cover neither nodes nor other labels nor unrelated flows.
 */
export function layoutProblems(l: Layout): string[] {
  const out: string[] = [];
  const inter = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  for (const n of l.nodes)
    n.label.forEach((line, k) => {
      const room = n.box.w - (n.shape === "actor" ? 28 : 16);
      if (nodeTextWidth(line, k === 0) > room) out.push(`node ${n.id} text "${line}" is too wide`);
    });
  const labels = l.edges
    .map((e, i) => ({ i, e }))
    .filter(({ e }) => e.label.length)
    .map(({ i, e }) => {
      const w = labelWidth(e.label);
      const h = labelHeight(e.label);
      return { i, e, box: { x: e.labelAt[0] - w / 2, y: e.labelAt[1] - h / 2, w, h } };
    });
  for (const a of labels) {
    for (const n of l.nodes)
      if (inter(a.box, n.box)) out.push(`label of ${a.e.from}->${a.e.to} covers node ${n.id}`);
    for (const g of l.groups)
      if (inter(a.box, titleBox(g))) out.push(`label of ${a.e.from}->${a.e.to} covers the title of ${g.id}`);
    for (const b of labels)
      if (b.i > a.i && inter(a.box, b.box))
        out.push(`labels of ${a.e.from}->${a.e.to} and ${b.e.from}->${b.e.to} overlap`);
    l.edges.forEach((e, j) => {
      if (j === a.i) return;
      for (let k = 0; k < e.points.length - 1; k++) {
        const [x1, y1] = e.points[k]!;
        const [x2, y2] = e.points[k + 1]!;
        const seg = {
          x: Math.min(x1, x2),
          y: Math.min(y1, y2),
          w: Math.abs(x2 - x1) || 1,
          h: Math.abs(y2 - y1) || 1,
        };
        const shared = e.from === a.e.from || e.to === a.e.to;
        if (!shared && inter(seg, a.box))
          out.push(`flow ${e.from}->${e.to} runs through label of ${a.e.from}->${a.e.to}`);
      }
    });
  }
  for (let i = 0; i < l.nodes.length; i++)
    for (let j = i + 1; j < l.nodes.length; j++)
      if (inter(l.nodes[i]!.box, l.nodes[j]!.box))
        out.push(`nodes ${l.nodes[i]!.id} and ${l.nodes[j]!.id} overlap`);
  for (const e of l.edges)
    for (const n of l.nodes) {
      if (n.id === e.from || n.id === e.to) continue;
      const b = { x: n.box.x + 2, y: n.box.y + 2, w: n.box.w - 4, h: n.box.h - 4 };
      for (let k = 0; k < e.points.length - 1; k++) {
        const [x1, y1] = e.points[k]!;
        const [x2, y2] = e.points[k + 1]!;
        const seg = {
          x: Math.min(x1, x2),
          y: Math.min(y1, y2),
          w: Math.abs(x2 - x1) || 1,
          h: Math.abs(y2 - y1) || 1,
        };
        if (inter(seg, b)) out.push(`flow ${e.from}->${e.to} crosses node ${n.id}`);
      }
    }
  return out;
}
