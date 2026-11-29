import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The update procedure must target the installation's own Compose project: one selection step,
// no silent default, and the same quoted variable in every Compose command that follows.
const doc = readFileSync(join(__dirname, "../../docs/deployment.md"), "utf8");
const start = doc.indexOf("## Update an existing installation");
const end = doc.indexOf("\n## ", start + 1);
const section = doc.slice(start, end < 0 ? undefined : end);
const blocks = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]!);
const selectBlock = blocks.find((b) => b.includes("read -r -p") && b.includes("tenantops_project"))!;

describe("update procedure Compose project handling", () => {
  it("selects the project before any other command and never defaults it", () => {
    expect(selectBlock).toBeDefined();
    expect(blocks.indexOf(selectBlock)).toBe(0);
    expect(section).not.toMatch(/tenantops_project=/);
    expect(section).not.toMatch(/\beval\b/);
  });

  it("uses the quoted project variable in every Compose command after the selection", () => {
    const calls = blocks.flatMap((b) => b.match(/docker compose[^\n]*/g) ?? []);
    const other = calls.filter(
      (c) => c !== "docker compose ls --all" && !c.startsWith('docker compose -p "${tenantops_project:?}"'),
    );
    // The selection step itself checks services with the validated "$tenantops_project".
    expect(other.every((c) => c.startsWith('docker compose -p "$tenantops_project" ps -q'))).toBe(true);
    expect(calls.length).toBeGreaterThan(10);
    expect(section).not.toMatch(/-p tenantops\b(?!_)/);
  });

  it("every bash block parses", () => {
    for (const b of blocks) expect(spawnSync("bash", ["-n"], { input: b }).status).toBe(0);
  });

  describe("selection check against a stub docker", () => {
    // Stub: project "existing" runs all services from $HOME/tenantops; "elsewhere" runs them from
    // another directory; "partial" has no worker. Every docker call is logged.
    const setup = () => {
      const home = mkdtempSync(join(tmpdir(), "tenantops-runbook-"));
      const checkout = join(home, "tenantops");
      const bin = join(home, "bin");
      mkdirSync(checkout);
      mkdirSync(bin);
      writeFileSync(
        join(bin, "docker"),
        `#!/usr/bin/env bash
echo "$*" >> "$HOME/docker.log"
if [ "$1 $2" = "compose ls" ]; then echo "NAME STATUS"; echo "existing running(3)"; exit 0; fi
if [ "$1 $2" = "compose -p" ] && [ "$4" = "ps" ]; then
  case "$3:$6" in
    existing:*|elsewhere:*) echo "c-$3-$6" ;;
    partial:tenantops-postgres|partial:tenantops-web) echo "c-$3-$6" ;;
  esac
  exit 0
fi
if [ "$1" = "inspect" ]; then
  case "$4" in c-elsewhere-*) echo "/srv/other" ;; *) echo "$HOME/tenantops" ;; esac
  exit 0
fi
echo "unexpected docker call: $*" >&2; exit 99
`,
      );
      chmodSync(join(bin, "docker"), 0o755);
      return { home, bin };
    };
    const run = (project: string) => {
      const { home, bin } = setup();
      try {
        const r = spawnSync("bash", ["-c", selectBlock], {
          input: `${project}\n`,
          env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, HOME: home },
          encoding: "utf8",
        });
        let log = "";
        try {
          log = readFileSync(join(home, "docker.log"), "utf8");
        } catch {
          log = "";
        }
        return { status: r.status, out: r.stdout + r.stderr, log };
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    };

    it("accepts the existing project started from this checkout", () => {
      const r = run("existing");
      expect(r.status).toBe(0);
      expect(r.out).toContain("Using Compose project: existing");
    });

    it("stops for an unknown project, a missing service or another checkout", () => {
      expect(run("tenantops").status).toBe(1);
      const partial = run("partial");
      expect(partial.status).toBe(1);
      expect(partial.out).toContain("no running tenantops-worker");
      const elsewhere = run("elsewhere");
      expect(elsewhere.status).toBe(1);
      expect(elsewhere.out).toContain("another directory");
    });

    it("rejects an empty or malformed name before calling Compose for it", () => {
      for (const bad of ["", "-p", "../x", "Tenant Ops", "a;b"]) {
        const r = run(bad);
        expect(r.status).not.toBe(0);
        expect(r.log).not.toMatch(/compose -p /);
      }
    });
  });
});
