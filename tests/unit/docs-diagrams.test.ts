import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DiagramError, layoutDiagram, layoutProblems, parseDiagram } from "../../src/lib/diagram";

function docsFiles(dir = "docs"): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? docsFiles(p) : p.endsWith(".md") ? [p] : [];
  });
}

function mermaidBlocks(file: string): string[] {
  const out: string[] = [];
  const re = /```mermaid\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  const src = readFileSync(file, "utf8");
  while ((m = re.exec(src))) out.push(m[1]!);
  return out;
}

describe("documentation diagrams", () => {
  const blocks = docsFiles().flatMap((f) => mermaidBlocks(f).map((src, i) => ({ id: `${f}#${i + 1}`, src })));

  it("exist in the architecture and data model documents", () => {
    expect(blocks.filter((b) => b.id.startsWith("docs/architecture.md")).length).toBeGreaterThanOrEqual(7);
    expect(blocks.some((b) => b.id.startsWith("docs/data-model.md"))).toBe(true);
  });

  it.each(blocks.map((b) => [b.id, b.src] as const))("%s parses and lays out readably", (_id, src) => {
    const d = parseDiagram(src);
    const l = layoutDiagram(d);
    expect(layoutProblems(l)).toEqual([]);
    expect(l.width).toBeLessThanOrEqual(1500);
    // Every edge label line fits within the drawing.
    for (const e of l.edges) {
      expect(e.labelAt[0]).toBeGreaterThan(0);
      expect(e.labelAt[0]).toBeLessThan(l.width);
    }
  });

  it("rejects directives, interaction, styling, markup and links", () => {
    const bad = [
      '%%{init: {"securityLevel": "loose"}}%%\nflowchart LR\n  a["A"]\n  %% @pos a 0 0',
      'flowchart LR\n  a["A"]\n  click a "https://example.com"\n  %% @pos a 0 0',
      'flowchart LR\n  a["A"]\n  style a fill:#f00\n  %% @pos a 0 0',
      'flowchart LR\n  a["<img src=x onerror=alert(1)>"]\n  %% @pos a 0 0',
      'flowchart LR\n  a["see https://example.com"]\n  %% @pos a 0 0',
      'flowchart LR\n  a["A &amp; B"]\n  %% @pos a 0 0',
      'flowchart LR\n  a["A"]\n  a --> b\n  %% @pos a 0 0',
      'flowchart LR\n  a["A"]',
      'graph TD\n  a["A"]\n  %% @pos a 0 0',
      'flowchart LR\n  a["A"]:::x\n  %% @pos a 0 0',
    ];
    for (const src of bad) expect(() => parseDiagram(src), src).toThrow(DiagramError);
  });

  it("keeps planned components and flows distinguishable", () => {
    const d = parseDiagram(
      'flowchart LR\n  %% @pos a 0 0\n  %% @pos b 1 0\n  a["Built"]\n  b["Future<br/>planned"]\n  class b planned\n  a -.->|"later"| b',
    );
    const l = layoutDiagram(d);
    expect(l.legend).toEqual(expect.arrayContaining(["box", "planned", "dashedFlow"]));
    expect(d.nodes.get("b")!.label).toEqual(["Future", "planned"]);
  });
});
