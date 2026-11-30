import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";

// Capture path of scripts/ops/restore-drill.sh when the operator cannot traverse the app-owned
// secrets directory (mode 0000 here; 0700 owned by another UID on a real host). The stub sudo
// emulates root's access by granting traversal only for the duration of one command, then
// restores the original mode, so the test proves the script asks the privileged helper instead
// of treating the key ring as missing, and never loosens the directory.
const script = resolve(__dirname, "../../scripts/ops/restore-drill.sh");
const KEYRING = '{"active":"1","keys":{"1":"c3ludGhldGljLWNhcHR1cmUta2V5LXJpbmctdGVzdDE="}}';

function sandbox(opts: { keyring?: boolean; sudoFails?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tenantops-capture-"));
  const bin = join(dir, "bin");
  const checkout = join(dir, "checkout");
  mkdirSync(bin);
  mkdirSync(join(checkout, "secrets"), { recursive: true });
  writeFileSync(join(checkout, "compose.yaml"), "services: {}\n");
  writeFileSync(join(checkout, ".env"), "APP_PORT=3080\n");
  if (opts.keyring !== false)
    writeFileSync(join(checkout, "secrets", "keyring.json"), KEYRING, { mode: 0o600 });
  chmodSync(join(checkout, "secrets"), 0o000);
  spawnSync("git", ["init", "-q"], { cwd: checkout });
  spawnSync("git", ["add", "compose.yaml"], { cwd: checkout });
  spawnSync(
    "git",
    [
      "-c",
      "user.name=Example",
      "-c",
      "user.email=example@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "synthetic",
    ],
    { cwd: checkout },
  );
  writeFileSync(
    join(bin, "sudo"),
    `#!/usr/bin/env bash
echo "sudo $1" >> "${dir}/sudo.log"
[ -n "\${SUDO_FAILS:-}" ] && exit 1
chmod 700 "${checkout}/secrets"; "$@"; rc=$?; chmod 000 "${checkout}/secrets"; exit $rc
`,
  );
  writeFileSync(
    join(bin, "docker"),
    `#!/usr/bin/env bash
echo "$*" >> "${dir}/docker.log"
case "$*" in
  "compose -p prod ps -q --status running tenantops-postgres") echo pg ;;
  *"recovery-manifest --out -"*) echo '{"format":1}' ;;
  *"pg_dump"*) echo "synthetic dump" ;;
  *"pg_restore -l"*) cat > /dev/null; echo "synthetic listing" ;;
esac
exit 0
`,
  );
  chmodSync(join(bin, "sudo"), 0o755);
  chmodSync(join(bin, "docker"), 0o755);
  const out = join(dir, "capture-out");
  const run = () => {
    const r = spawnSync("bash", [script, "capture", "--source", "prod", "--out", out], {
      cwd: checkout,
      encoding: "utf8",
      env: {
        NODE_ENV: "test",
        PATH: `${bin}:${process.env.PATH}`,
        HOME: dir,
        ...(opts.sudoFails ? { SUDO_FAILS: "1" } : {}),
      } as NodeJS.ProcessEnv,
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const log = (n: string) => (existsSync(join(dir, n)) ? readFileSync(join(dir, n), "utf8") : "");
  const done = () => {
    chmodSync(join(checkout, "secrets"), 0o700);
    rmSync(dir, { recursive: true, force: true });
  };
  return { checkout, out, run, log, done };
}

describe.runIf(userInfo().uid !== 0)("restore drill capture with an untraversable secrets directory", () => {
  it("checks and copies an existing key ring through the sudo helper without loosening permissions", () => {
    const s = sandbox();
    try {
      const r = s.run();
      expect(r.out).not.toContain("run capture in the installation checkout");
      expect(r.status, r.out).toBe(0);
      expect(s.log("sudo.log")).toMatch(/sudo sh\n/);
      expect(s.log("sudo.log")).toMatch(/sudo install\n/);
      expect(readFileSync(join(s.out, "keyring.json"), "utf8")).toBe(KEYRING);
      expect((statSync(join(s.out, "keyring.json")).mode & 0o777).toString(8)).toBe("600");
      expect((statSync(s.out).mode & 0o777).toString(8)).toBe("700");
      expect((statSync(join(s.checkout, "secrets")).mode & 0o777).toString(8)).toBe("0");
    } finally {
      s.done();
    }
  });

  it("reports a key ring that is really missing as missing, before any Docker call", () => {
    const s = sandbox({ keyring: false });
    try {
      const r = s.run();
      expect(r.status).toBe(1);
      expect(r.out).toContain("secrets/keyring.json does not exist");
      expect(s.log("docker.log")).toBe("");
      expect(existsSync(s.out)).toBe(false);
    } finally {
      s.done();
    }
  });

  it("fails closed when the privileged check itself fails, without claiming the file is missing", () => {
    const s = sandbox({ sudoFails: true });
    try {
      const r = s.run();
      expect(r.status).toBe(1);
      expect(r.out).toContain("cannot check secrets/keyring.json: the privileged check (sudo) failed");
      expect(r.out).not.toContain("does not exist");
      expect(s.log("docker.log")).toBe("");
      expect(existsSync(s.out)).toBe(false);
    } finally {
      s.done();
    }
  });
});
