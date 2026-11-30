import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Safety refusals of scripts/ops/restore-drill.sh, run against a stub docker that logs every call.
// The source project "prod" runs postgres, web and worker; "taken" already has containers.
const script = resolve(__dirname, "../../scripts/ops/restore-drill.sh");

function sandbox(opts: { webRunning?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tenantops-drill-"));
  const bin = join(dir, "bin");
  const checkout = join(dir, "checkout");
  mkdirSync(bin);
  mkdirSync(join(checkout, "secrets"), { recursive: true });
  writeFileSync(join(checkout, ".env"), "APP_PORT=3080\n");
  writeFileSync(join(checkout, "compose.yaml"), "services: {}\n");
  writeFileSync(join(checkout, "secrets", "keyring.json"), "{}");
  writeFileSync(
    join(bin, "docker"),
    `#!/usr/bin/env bash
echo "$*" >> "${dir}/docker.log"
case "$*" in
  "ps -aq --filter label=com.docker.compose.project=taken") echo c1 ;;
  "compose -p prod ps -q --status running tenantops-postgres") echo pg ;;
  "compose -p prod ps -q --status running tenantops-web") ${opts.webRunning ? "echo web" : "true"} ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const capture = join(dir, "capture");
  mkdirSync(capture);
  writeFileSync(join(capture, "tenantops.dump"), "synthetic");
  writeFileSync(join(capture, "recovery-manifest.json"), "{}");
  writeFileSync(join(capture, "source-project.txt"), "prod\n");
  writeFileSync(join(capture, "env"), "APP_PORT=3080\n");
  const run = (...args: string[]) => {
    const r = spawnSync("bash", [script, ...args], {
      cwd: checkout,
      env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, HOME: dir },
      encoding: "utf8",
    });
    const log = existsSync(join(dir, "docker.log")) ? readFileSync(join(dir, "docker.log"), "utf8") : "";
    return { status: r.status, err: r.stderr, log };
  };
  return { dir, capture, run, done: () => rmSync(dir, { recursive: true, force: true }) };
}
const mutating = /compose .*\b(up|exec|run|down)\b/;

describe("restore drill script safety", () => {
  it("capture refuses while web or worker runs, and never overwrites a capture", () => {
    const s = sandbox({ webRunning: true });
    try {
      const r = s.run("capture", "--source", "prod", "--out", join(s.dir, "new-capture"));
      expect(r.status).toBe(1);
      expect(r.err).toContain("tenantops-web is running in prod");
      expect(r.log).not.toMatch(mutating);
      expect(existsSync(join(s.dir, "new-capture"))).toBe(false);
      const again = s.run("capture", "--source", "prod", "--out", s.capture);
      expect(again.status).toBe(1);
      expect(again.err).toContain("already exists");
    } finally {
      s.done();
    }
  });

  it("restore refuses the source project, a project in use, the source port and bad names before any change", () => {
    const s = sandbox();
    try {
      const cases: Array<[string[], string]> = [
        [["--project", "prod"], "must differ from the source project"],
        [["--project", "taken"], "already has containers or volumes"],
        [["--project", "drill1", "--port", "3080"], "source installation's port"],
        [["--project", "Bad Name"], "not a valid Compose project name"],
        [["--project", "-p"], "not a valid Compose project name"],
      ];
      for (const [args, message] of cases) {
        const r = s.run("restore", "--capture", s.capture, ...args);
        expect(r.status, args.join(" ")).toBe(1);
        expect(r.err).toContain(message);
      }
      expect(s.run("restore", "--capture", s.capture).log).not.toMatch(mutating);
      expect(existsSync(join(s.capture, "drill-prod"))).toBe(false);
    } finally {
      s.done();
    }
  });

  it("verify and cleanup act only on a drill directory created by restore for that project", () => {
    const s = sandbox();
    try {
      for (const cmd of ["verify", "cleanup"]) {
        const r = s.run(cmd, "--capture", s.capture, "--project", "prod");
        expect(r.status).toBe(1);
        expect(r.err).toContain("was not created by 'restore'");
        expect(r.log).not.toMatch(mutating);
      }
      mkdirSync(join(s.capture, "drill-other"));
      writeFileSync(join(s.capture, "drill-other", ".tenantops-drill"), "someone-else\n");
      expect(s.run("cleanup", "--capture", s.capture, "--project", "other").status).toBe(1);
    } finally {
      s.done();
    }
  });
});
