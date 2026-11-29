import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALL_DOCS,
  canRead,
  docBySlug,
  resolveDocLink,
  visibleSections,
} from "../../src/server/docs/manifest";
import { headingsOf, parseBlocks, slugify } from "../../src/lib/markdown-model";

function docsFiles(dir = "docs"): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? docsFiles(p) : p.endsWith(".md") ? [p] : [];
  });
}

describe("knowledge center manifest", () => {
  it("every manifest page exists and every document is listed", () => {
    for (const d of ALL_DOCS) expect(existsSync(join("docs", d.file)), d.file).toBe(true);
    const listed = new Set(ALL_DOCS.map((d) => join("docs", d.file)));
    expect(docsFiles().filter((f) => !listed.has(f))).toEqual([]);
    expect(new Set(ALL_DOCS.map((d) => d.slug)).size).toBe(ALL_DOCS.length);
  });

  it("every shipped module has a guide reachable by standard users", () => {
    const guides = [
      "dashboard-and-findings",
      "users-and-guests",
      "licenses-and-entitlements",
      "sharepoint",
      "devices",
      "identity-security",
      "groups-and-teams",
      "shared-mailboxes",
      "apps-and-credentials",
      "defender-alerts",
      "operations-and-approvals",
      "tasks",
      "audit-and-exports",
      "assistant",
      "mcp",
      "account-and-sessions",
      "workspace-settings",
      "microsoft-connection",
      "branding-and-appearance",
    ];
    for (const g of guides) {
      const doc = docBySlug(`guides/${g}`);
      expect(doc, g).toBeDefined();
      expect(canRead(doc!, false), g).toBe(true);
    }
    const coverage = readFileSync("docs/guides/coverage.md", "utf8");
    for (const g of guides) expect(coverage.includes(`${g}.md`), `coverage links ${g}`).toBe(true);
  });

  it("standard users do not see administrator-only pages", () => {
    const visible = visibleSections(false).flatMap((s) => s.pages);
    expect(visible.some((d) => d.slug === "deployment")).toBe(false);
    expect(visible.some((d) => d.slug === "guides/getting-started")).toBe(false);
    expect(visible.some((d) => d.slug === "guides/account-and-sessions")).toBe(true);
    expect(visibleSections(true).flatMap((s) => s.pages)).toHaveLength(ALL_DOCS.length);
  });

  it("resolves relative links only to manifest pages", () => {
    expect(resolveDocLink("guides/sharepoint", "../permission-matrix.md#sharepoint-scope-notes")).toBe(
      "/docs/permission-matrix#sharepoint-scope-notes",
    );
    expect(resolveDocLink("guides/sharepoint", "operations-and-approvals.md")).toBe(
      "/docs/guides/operations-and-approvals",
    );
    expect(resolveDocLink("index", "adr/0001-queue-and-worker.md")).toBe("/docs/adr/0001-queue-and-worker");
    expect(resolveDocLink("index", "../src/server/db/schema.ts")).toBeNull();
    expect(resolveDocLink("index", "../../etc/passwd.md")).toBeNull();
    expect(resolveDocLink("index", "javascript:alert(1)")).toBeNull();
  });
});

describe("documentation links", () => {
  const files = docsFiles();
  const anchors = new Map(
    files.map((f) => [normalize(f), new Set(headingsOf(readFileSync(f, "utf8")).map((h) => h.id))]),
  );

  it.each(files)("%s has no broken relative links or anchors", (file) => {
    const src = readFileSync(file, "utf8").replace(/```[\s\S]*?```/g, "");
    const broken: string[] = [];
    for (const m of src.matchAll(/\]\(([^)\s]+)\)/g)) {
      const href = m[1]!;
      if (/^(https:|mailto:)/.test(href)) continue;
      if (href.startsWith("#")) {
        if (!anchors.get(normalize(file))!.has(href.slice(1))) broken.push(href);
        continue;
      }
      const [path, anchor] = href.split("#");
      const target = normalize(join(dirname(file), path!));
      if (!existsSync(target)) {
        broken.push(href);
        continue;
      }
      if (anchor && target.endsWith(".md") && !anchors.get(target)?.has(anchor)) broken.push(href);
    }
    expect(broken).toEqual([]);
  });
});

describe("markdown model", () => {
  it("keeps raw HTML as text and builds GitHub-style anchors", () => {
    const blocks = parseBlocks(
      "# Title\n\n<script>alert(1)</script>\n\n## 4. Entra SSO (optional)\n\n## 4. Entra SSO (optional)",
    );
    expect(blocks[1]).toEqual({ type: "paragraph", text: "<script>alert(1)</script>" });
    expect(blocks.filter((b) => b.type === "heading").map((b) => (b as { id: string }).id)).toEqual([
      "title",
      "4-entra-sso-optional",
      "4-entra-sso-optional-1",
    ]);
    expect(slugify("Branding, administration UI and sign-in batch, 21 November 2026")).toBe(
      "branding-administration-ui-and-sign-in-batch-21-november-2026",
    );
  });

  it("parses nested lists and indented code fences", () => {
    const blocks = parseBlocks(
      "1. First\n   - child a\n   - child b\n2. Second\n\n   ```bash\n   echo synthetic\n   ```\n",
    );
    const list = blocks[0] as Extract<(typeof blocks)[number], { type: "list" }>;
    expect(list.items).toHaveLength(2);
    expect(list.items[0]!.children?.items.map((i) => i.text)).toEqual(["child a", "child b"]);
    expect(blocks[1]).toEqual({ type: "code", lang: "bash", text: "echo synthetic" });
  });
});
