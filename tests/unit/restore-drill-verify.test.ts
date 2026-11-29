import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// The restore and verify paths of scripts/ops/restore-drill.sh with stub docker and sudo. The stub
// docker answers each CLI step according to SCENARIO; the stub sudo records requested ownership
// (tests run without root) and performs the copy with the requested mode.
const script = resolve(__dirname, "../../scripts/ops/restore-drill.sh");

function sandbox(scenario: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tenantops-drill-verify-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "docker"),
    `#!/usr/bin/env bash
echo "$*" >> "${dir}/docker.log"
case "$*" in
  *"ps -aq"*|*"volume ls"*) exit 0 ;;
  *"image inspect"*) [ -z "\${NO_IMAGE:-}" ]; exit $? ;;
  *"exec -T tenantops-postgres pg_restore"*) cat > /dev/null; exit 0 ;;
  *"verify-restore"*)
    n=$(( $(cat "${dir}/verify.count" 2>/dev/null || echo 0) + 1 )); echo $n > "${dir}/verify.count"
    var="VERIFY_$n"; code="\${!var:-0}"; echo "Restore verified."; exit "$code" ;;
  *"check-mfa"*) cat > /dev/null; echo "OK second factor"; exit "\${MFA:-0}" ;;
  *"check-wrong-key"*)
    case "\${WRONG:-ok}" in
      ok) echo "WRONG_KEY_RESULT=fail-closed"; exit 0 ;;
      docker125) echo "Error response from daemon: synthetic" >&2; exit 125 ;;
      noline) exit 0 ;;
      linenonzero) echo "WRONG_KEY_RESULT=fail-closed"; exit 1 ;;
      opened) echo "WRONG_KEY_RESULT=opened reason=values_opened"; exit 3 ;;
      inconclusive) echo "WRONG_KEY_RESULT=inconclusive reason=no_encrypted_values"; exit 1 ;;
    esac ;;
esac
exit 0
`,
  );
  writeFileSync(
    join(bin, "sudo"),
    `#!/usr/bin/env bash
if [ "$1" = install ]; then
  shift; mode=""; owner=""
  while [ "$#" -gt 2 ]; do case "$1" in -m) mode="$2"; shift 2 ;; -o) owner="$2"; shift 2 ;; -g) shift 2 ;; *) shift ;; esac; done
  echo "install mode=$mode owner=$owner $(basename "$2")" >> "${dir}/sudo.log"
  install -m "$mode" "$1" "$2"; exit $?
fi
exec "$@"
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "sudo"), 0o755);
  const capture = join(dir, "capture");
  mkdirSync(capture, { mode: 0o700 });
  writeFileSync(join(capture, "tenantops.dump"), "synthetic dump");
  writeFileSync(join(capture, "recovery-manifest.json"), "{}");
  writeFileSync(join(capture, "source-project.txt"), "prod\n");
  writeFileSync(
    join(capture, "env"),
    "APP_PORT=3080\nAPP_BASE_URL=https://tenantops.example.com\nCOMPOSE_FILE=compose.yaml:compose.sso.yaml\nENTRA_SSO_CLIENT_ID=00000000-0000-4000-8000-000000000000\nAUTOMATION_ALLOWED_ORIGINS=https://n8n.example.com\nAI_ALLOWED_PRIVATE_ENDPOINTS=10.0.0.5:11434\n",
  );
  writeFileSync(
    join(capture, "keyring.json"),
    '{"active":"1","keys":{"1":"c3ludGhldGljLXN5bnRoZXRpYy1zeW50aGV0aWMtMTI="}}',
  );
  const run = (args: string[], input = "") => {
    const r = spawnSync("bash", [script, ...args], {
      input,
      encoding: "utf8",
      env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}`, HOME: dir, ...scenario },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const log = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  return { dir, capture, run, log, done: () => rmSync(dir, { recursive: true, force: true }) };
}

function restored(scenario: Record<string, string> = {}) {
  const s = sandbox(scenario);
  const r = s.run(["restore", "--capture", s.capture, "--project", "drill1", "--port", "3093"]);
  expect(r.status, r.out).toBe(0);
  return s;
}
const verifyArgs = (s: ReturnType<typeof sandbox>) => [
  "verify",
  "--capture",
  s.capture,
  "--project",
  "drill1",
];
const INPUT = "admin@example.com\n123456\n";

describe("restore drill restore path", () => {
  it("installs each secret for its container user with mode 0600 and writes a minimal, inert .env", () => {
    const s = restored();
    try {
      const sudo = s.log("sudo.log");
      for (const f of ["postgres_password", "app_db_password"])
        expect(sudo).toContain(`install mode=600 owner=999 ${f}`);
      for (const f of ["database_url", "migration_database_url", "keyring.json"])
        expect(sudo).toContain(`install mode=600 owner=1000 ${f}`);
      const secrets = join(s.capture, "drill-drill1", "secrets");
      for (const f of readdirSync(secrets)) {
        const st = statSync(join(secrets, f));
        if (st.isFile()) expect((st.mode & 0o077).toString(8), f).toBe("0");
      }
      expect(readdirSync(join(secrets, "connector"))).toEqual([]);
      expect(existsSync(join(s.capture, "drill-drill1", "staging"))).toBe(false);
      const env = readFileSync(join(s.capture, "drill-drill1", ".env"), "utf8");
      expect(env).toBe(
        "APP_PORT=3093\nAPP_BASE_URL=http://127.0.0.1:3093\nTRUST_PROXY_IP_HEADER=none\nLOG_LEVEL=info\nTENANTOPS_IMAGE_TAG=0.1.0\n",
      );
      expect(s.log("docker.log")).not.toMatch(/up .*tenantops-(web|worker)/);
    } finally {
      s.done();
    }
  });

  it("refuses without the image to use and records a disposable image tag", () => {
    const s = sandbox({ NO_IMAGE: "1" });
    try {
      const r = s.run(["restore", "--capture", s.capture, "--project", "drill1", "--port", "3093"]);
      expect(r.status).toBe(1);
      expect(r.out).toContain("image tenantops-web:0.1.0 not found");
      expect(s.log("docker.log")).not.toMatch(/compose .*\b(up|exec|run)\b/);
      expect(existsSync(join(s.capture, "drill-drill1"))).toBe(false);
    } finally {
      s.done();
    }
    const t = sandbox();
    try {
      const r = t.run([
        "restore",
        "--capture",
        t.capture,
        "--project",
        "drill1",
        "--port",
        "3093",
        "--image-tag",
        "drill-20261129",
      ]);
      expect(r.status, r.out).toBe(0);
      expect(readFileSync(join(t.capture, "drill-drill1", ".env"), "utf8")).toContain(
        "TENANTOPS_IMAGE_TAG=drill-20261129\n",
      );
      expect(
        t.run(["restore", "--capture", t.capture, "--project", "drill2", "--image-tag", "bad tag"]).status,
      ).toBe(1);
    } finally {
      t.done();
    }
  });

  it("uses configured container user ids", () => {
    const s = restored({ APP_UID: "1500", PG_UID: "70" });
    try {
      expect(s.log("sudo.log")).toContain("install mode=600 owner=1500 keyring.json");
      expect(s.log("sudo.log")).toContain("install mode=600 owner=70 postgres_password");
    } finally {
      s.done();
    }
  });
});

describe("restore drill verify path", () => {
  it("passes only when every check reports its expected result", () => {
    const s = restored();
    try {
      const r = s.run(verifyArgs(s), INPUT);
      expect(r.out).toContain("OK wrong key ring");
      expect(r.out).toContain("Restore drill verified.");
      expect(r.status).toBe(0);
      expect(s.log("verify.count").trim()).toBe("2");
    } finally {
      s.done();
    }
  });

  it("fails on every wrong-key outcome other than the structured fail-closed result", () => {
    for (const wrong of ["docker125", "noline", "linenonzero", "opened", "inconclusive"]) {
      const s = restored({ WRONG: wrong });
      try {
        const r = s.run(verifyArgs(s), INPUT);
        expect(r.status, wrong).toBe(1);
        expect(r.out, wrong).toContain("FAIL wrong key ring check");
        expect(r.out, wrong).toContain("Restore drill NOT verified.");
        expect(r.out, wrong).not.toContain("Restore drill verified.");
      } finally {
        s.done();
      }
    }
  });

  it("fails when the restored data does not match, or changes during verification, or MFA fails", () => {
    const scenarios: Record<string, string>[] = [{ VERIFY_1: "1" }, { VERIFY_2: "1" }, { MFA: "1" }];
    for (const scenario of scenarios) {
      const s = restored(scenario);
      try {
        const r = s.run(verifyArgs(s), INPUT);
        expect(r.status, JSON.stringify(scenario)).toBe(1);
        expect(r.out).toContain("Restore drill NOT verified.");
      } finally {
        s.done();
      }
    }
  });
});
