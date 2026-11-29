import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ACTIONS, SOURCES } from "@/server/microsoft/catalog";
import { COLLECTORS } from "@/server/microsoft/collectors/registry";
import { QUERY_FIELDS } from "@/server/inventory/store";
import { SCRIPT_CATALOG } from "@/server/powershell/runner";
import { APP_VERSION } from "@/lib/version";
import { en } from "@/lib/i18n/en";
import { de } from "@/lib/i18n/de";
import { canonical } from "@/server/operations/previews";

describe("catalog consistency", () => {
  it("has a collector for every source except job-produced ones", () => {
    for (const s of SOURCES)
      if (s.key !== "sharepoint.version_analysis") expect(COLLECTORS[s.key], s.key).toBeDefined();
  });
  it("every registered script exists in the versioned catalog", () => {
    for (const f of Object.values(SCRIPT_CATALOG))
      expect(() => readFileSync(`scripts/powershell/${f}`)).not.toThrow();
  });
  it("lists every source and write action in docs/permission-matrix.md", () => {
    const doc = readFileSync("docs/permission-matrix.md", "utf8");
    for (const s of SOURCES) expect(doc, s.key).toContain(s.key);
    for (const a of ACTIONS) expect(doc, a.key).toContain(a.key);
  });
  it("has UI labels for every source in both languages", () => {
    for (const s of SOURCES) {
      expect((en as Record<string, string>)[`src.${s.key}`], s.key).toBeDefined();
      expect((de as Record<string, string>)[`src.${s.key}`], s.key).toBeDefined();
    }
    expect(Object.keys(QUERY_FIELDS).length).toBeGreaterThan(10);
  });
  it("keeps the app version in sync with package.json", () => {
    expect(JSON.parse(readFileSync("package.json", "utf8")).version).toBe(APP_VERSION);
  });
  it("canonical JSON is key-order independent", () => {
    expect(canonical({ b: 1, a: [{ y: 2, x: 1 }] })).toBe(canonical({ a: [{ x: 1, y: 2 }], b: 1 }));
  });
});
