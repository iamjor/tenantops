import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ENVELOPE_COLUMNS } from "../../src/server/crypto/envelopes";

// Every column named *_enc in the schema stores a key-ring envelope. Key rotation and restore
// verification only see columns in the registry, so a column missing there would be left under an
// old key and lost when that key is removed.
describe("envelope column registry", () => {
  it("lists exactly the encrypted columns of the schema", () => {
    const source = readFileSync(resolve(__dirname, "../../src/server/db/schema.ts"), "utf8");
    const found: string[] = [];
    let table = "";
    for (const line of source.split("\n")) {
      const t = /pgTable\(\s*"([a-z_]+)"/.exec(line) ?? /^\s*"([a-z_]+)",\s*$/.exec(line);
      if (/pgTable\(/.test(line) && t) table = t[1]!;
      else if (/= pgTable\($/.test(line.trim())) table = "";
      else if (!table && t) table = t[1]!;
      const c = /text\("([a-z_]+_enc)"\)/.exec(line);
      if (c) found.push(`${table}.${c[1]}`);
    }
    expect(found.length).toBeGreaterThan(0);
    expect(found.every((f) => !f.startsWith("."))).toBe(true);
    expect(ENVELOPE_COLUMNS.map((c) => `${c.table}.${c.column}`).sort()).toEqual(found.sort());
  });
});
