import * as React from "react";
import {
  describeDiagram,
  labelHeight,
  labelWidth,
  layoutDiagram,
  parseDiagram,
  DiagramError,
  LEGEND_TEXT,
  legendItemWidth,
  type Layout,
} from "@/lib/diagram";

/**
 * Renders a documentation diagram (Mermaid flowchart subset, see src/lib/diagram.ts) as inline SVG
 * built from React elements. Colors come from theme tokens, so the diagram follows light and dark
 * mode. A text list of all flows sits below the drawing for screen readers and narrow screens.
 */
export function Diagram({ source, title }: { source: string; title: string }) {
  const id = React.useId().replace(/[^a-zA-Z0-9_-]/g, "");
  let layout: Layout;
  let flows: string[];
  try {
    const d = parseDiagram(source);
    layout = layoutDiagram(d);
    flows = describeDiagram(d);
  } catch (e) {
    return (
      <p role="alert" className="rounded-md border border-danger/40 bg-danger-bg p-3 text-sm text-danger">
        Diagram could not be rendered: {e instanceof DiagramError ? e.message : "invalid source"}
      </p>
    );
  }
  return (
    <figure className="my-4 space-y-2">
      <div
        className="overflow-x-auto rounded-lg border border-border bg-surface p-2"
        tabIndex={0}
        role="group"
        aria-label={title}
      >
        <svg
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          width={layout.width}
          height={layout.height}
          role="img"
          aria-labelledby={`${id}-t ${id}-d`}
          className="h-auto max-w-none"
          style={{ fontFamily: "var(--font-sans)" }}
        >
          <title id={`${id}-t`}>{title}</title>
          <desc id={`${id}-d`}>{flows.join(". ")}</desc>
          <defs>
            <marker
              id={`${id}-arrow`}
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="7"
              markerHeight="7"
              orient="auto-start-reverse"
            >
              <path d="M0,0 L10,5 L0,10 z" fill="var(--muted-foreground)" />
            </marker>
          </defs>
          {layout.groups.map((g) => (
            <g key={g.id}>
              <rect
                x={g.box.x}
                y={g.box.y}
                width={g.box.w}
                height={g.box.h}
                rx={10}
                fill="var(--surface-muted)"
                stroke="var(--border-strong)"
                strokeDasharray="6 4"
              />
              <text
                x={g.box.x + 10}
                y={g.box.y + 16}
                fontSize={12}
                fontWeight={600}
                fill="var(--muted-foreground)"
              >
                {g.title}
              </text>
            </g>
          ))}
          {layout.edges.map((e, i) => (
            <polyline
              key={`e${i}`}
              points={e.points.map((p) => p.join(",")).join(" ")}
              fill="none"
              stroke="var(--muted-foreground)"
              strokeWidth={1.5}
              strokeDasharray={e.dashed ? "5 4" : undefined}
              markerEnd={`url(#${id}-arrow)`}
            />
          ))}
          {layout.nodes.map((n) => {
            const planned = n.classes.has("planned");
            const external = n.shape === "actor" || n.classes.has("external");
            const { x, y, w, h } = n.box;
            const fill = external ? "var(--neutral-bg)" : "var(--surface)";
            const stroke = planned
              ? "var(--muted-foreground)"
              : external
                ? "var(--border-strong)"
                : "var(--primary)";
            const dash = planned ? "5 4" : undefined;
            const cy = y + h / 2 - ((n.label.length - 1) * 16) / 2 + 4 + (n.shape === "store" ? 5 : 0);
            return (
              <g key={n.id}>
                {n.shape === "store" ? (
                  <>
                    <path
                      d={`M${x},${y + 8} a${w / 2},8 0 0,1 ${w},0 v${h - 16} a${w / 2},8 0 0,1 ${-w},0 z`}
                      fill={fill}
                      stroke={stroke}
                      strokeWidth={1.5}
                      strokeDasharray={dash}
                    />
                    <path
                      d={`M${x},${y + 8} a${w / 2},8 0 0,0 ${w},0`}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={1.5}
                    />
                  </>
                ) : (
                  <rect
                    x={x}
                    y={y}
                    width={w}
                    height={h}
                    rx={n.shape === "actor" ? h / 2 : 8}
                    fill={fill}
                    stroke={stroke}
                    strokeWidth={1.5}
                    strokeDasharray={dash}
                  />
                )}
                <text textAnchor="middle" fontSize={13} fill="var(--foreground)">
                  {n.label.map((l, k) => (
                    <tspan key={k} x={x + w / 2} y={cy + k * 16} fontWeight={k === 0 ? 600 : 400}>
                      {l}
                    </tspan>
                  ))}
                </text>
              </g>
            );
          })}
          {layout.edges.map((e, i) =>
            e.label.length ? (
              <g key={`l${i}`}>
                <rect
                  x={e.labelAt[0] - labelWidth(e.label) / 2}
                  y={e.labelAt[1] - labelHeight(e.label) / 2}
                  width={labelWidth(e.label)}
                  height={labelHeight(e.label)}
                  rx={4}
                  fill="var(--background)"
                  stroke="var(--border)"
                />
                <text textAnchor="middle" fontSize={11} fill="var(--muted-foreground)">
                  {e.label.map((l, k) => (
                    <tspan key={k} x={e.labelAt[0]} y={e.labelAt[1] + 4 - (e.label.length - 1) * 7 + k * 14}>
                      {l}
                    </tspan>
                  ))}
                </text>
              </g>
            ) : null,
          )}
          <g transform={`translate(28 ${layout.legendY})`} fontSize={11} fill="var(--muted-foreground)">
            {layout.legend.map((k, i) => {
              const lx = layout.legend.slice(0, i).reduce((x, prev) => x + legendItemWidth(prev), 0);
              return (
                <g key={k} transform={`translate(${lx} 0)`}>
                  {k === "dashedFlow" ? (
                    <line
                      x1={0}
                      y1={6}
                      x2={22}
                      y2={6}
                      stroke="var(--muted-foreground)"
                      strokeWidth={1.5}
                      strokeDasharray="5 4"
                    />
                  ) : (
                    <rect
                      x={0}
                      y={0}
                      width={22}
                      height={12}
                      rx={k === "actor" ? 6 : k === "store" ? 5 : 3}
                      fill={
                        k === "actor"
                          ? "var(--neutral-bg)"
                          : k === "boundary"
                            ? "var(--surface-muted)"
                            : "var(--surface)"
                      }
                      stroke={
                        k === "box"
                          ? "var(--primary)"
                          : k === "planned"
                            ? "var(--muted-foreground)"
                            : "var(--border-strong)"
                      }
                      strokeDasharray={k === "planned" || k === "boundary" ? "4 3" : undefined}
                    />
                  )}
                  <text x={28} y={10}>
                    {LEGEND_TEXT[k]}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
      </div>
      <figcaption className="text-xs text-muted-foreground">{title}</figcaption>
      <details className="text-xs">
        <summary className="cursor-pointer text-muted-foreground">Text description of the flows</summary>
        <ul className="mt-1 list-disc space-y-0.5 pl-5">
          {flows.map((f, i) => (
            <li key={i}>{f}</li>
          ))}
        </ul>
      </details>
    </figure>
  );
}
