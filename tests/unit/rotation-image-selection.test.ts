import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// docs/backup-restore.md: one-shot key commands must run the image the installation runs. The
// documented selection block is executed against a stub docker; every raw docker run in the key
// rotation section must use the selected image id without pulling.
const doc = readFileSync(resolve(__dirname, "../../docs/backup-restore.md"), "utf8");
const section = doc.slice(doc.indexOf("## Key rotation"));
const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);
const select = blocks.find((b) => b.includes("tenantops_configured_image"))!;

function run(project: string) {
  const home = mkdtempSync(join(tmpdir(), "tenantops-image-"));
  const bin = join(home, "bin");
  mkdirSync(bin);
  mkdirSync(join(home, "tenantops"));
  writeFileSync(
    join(bin, "docker"),
    `#!/usr/bin/env bash
case "$*" in
  "compose -p test-install ps -aq tenantops-web"|"compose -p other-tag ps -aq tenantops-web"|"compose -p missing-tag ps -aq tenantops-web") echo c-web ;;
  "compose -p "*" ps -aq tenantops-web") ;;
  "inspect --format {{.Image}} c-web") echo sha256:aaaa ;;
  "compose -p test-install config --images") printf 'postgres:18.6-bookworm\\ntenantops-web:drill-1\\ntenantops-worker:drill-1\\n' ;;
  "compose -p other-tag config --images") printf 'postgres:18.6-bookworm\\ntenantops-web:0.1.0\\n' ;;
  "compose -p missing-tag config --images") printf 'tenantops-web:gone\\n' ;;
  "image inspect sha256:aaaa") ;;
  "image inspect --format {{.Id}} tenantops-web:drill-1") echo sha256:aaaa ;;
  "image inspect --format {{.Id}} tenantops-web:0.1.0") echo sha256:bbbb ;;
  "image inspect --format {{.Id}} tenantops-web:gone") echo "No such image" >&2; exit 1 ;;
  *pull*|*build*) echo "unexpected $*" >&2; exit 99 ;;
  *) echo "unexpected $*" >&2; exit 98 ;;
esac
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  try {
    const r = spawnSync("bash", ["-c", select], {
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: `${bin}:${process.env.PATH}`,
        HOME: home,
        tenantops_project: project,
      } as NodeJS.ProcessEnv,
    });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe("rotation image selection", () => {
  it("selects the image the installation runs, also for a uniquely tagged test installation", () => {
    const r = run("test-install");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("Key commands use tenantops-web:drill-1 (sha256:aaaa)");
    expect(r.out).not.toContain("unexpected");
  });

  it("stops when the configured tag is another image, is missing, or there is no web container", () => {
    const other = run("other-tag");
    expect(other.status).toBe(1);
    expect(other.out).toContain("not the image the installation runs");
    const missing = run("missing-tag");
    expect(missing.status).toBe(1);
    const none = run("no-container");
    expect(none.status).toBe(1);
    expect(none.out).toContain("No web container");
    for (const r of [other, missing, none]) expect(r.out).not.toMatch(/unexpected .*(pull|build)/);
  });

  it("runs every raw key command with the selected image id and never a fixed tag or a pull", () => {
    const runs = blocks.flatMap((b) => b.match(/docker run (?:[^\n]*\\\n)*[^\n]*/g) ?? []);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    for (const r of runs) {
      expect(r).toContain("--pull never");
      expect(r).toContain('"${tenantops_image:?}"');
    }
    expect(blocks.join("\n")).not.toContain("tenantops-web:0.1.0");
  });
});
