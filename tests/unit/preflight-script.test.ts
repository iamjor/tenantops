import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";

// scripts/ops/preflight.sh against a synthetic checkout. The container UIDs are mapped to the
// test user so ownership can be checked without root. File contents must never be printed.
const script = resolve(__dirname, "../../scripts/ops/preflight.sh");
const SENTINEL = "synthetic-secret-value-never-printed";
const uid = String(userInfo().uid);

function checkout(env: string) {
  const dir = mkdtempSync(join(tmpdir(), "tenantops-preflight-"));
  writeFileSync(join(dir, "compose.yaml"), "services: {}\n");
  mkdirSync(join(dir, "docker", "postgres"), { recursive: true });
  cpSync(
    resolve(__dirname, "../../docker/postgres/01-app-role.sh"),
    join(dir, "docker/postgres/01-app-role.sh"),
  );
  mkdirSync(join(dir, "secrets", "connector"), { recursive: true });
  chmodSync(join(dir, "secrets"), 0o700);
  chmodSync(join(dir, "secrets", "connector"), 0o700);
  for (const f of [
    "postgres_password",
    "app_db_password",
    "database_url",
    "migration_database_url",
    "keyring.json",
  ]) {
    writeFileSync(join(dir, "secrets", f), `${SENTINEL}\n`);
    chmodSync(join(dir, "secrets", f), 0o600);
  }
  writeFileSync(join(dir, ".env"), env);
  const run = () => {
    const r = spawnSync("bash", [script, dir], {
      encoding: "utf8",
      env: { ...process.env, PG_UID: uid, APP_UID: uid },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const done = () => {
    // Restore traversal so cleanup works after permission tests.
    spawnSync("chmod", ["-R", "u+rwx", dir]);
    rmSync(dir, { recursive: true, force: true });
  };
  return { dir, run, done };
}
const GOOD = "APP_BASE_URL=https://tenantops.example.com\nTRUST_PROXY_IP_HEADER=none\n";

describe("host preflight", () => {
  it("passes a correctly prepared checkout without printing secret contents", () => {
    const c = checkout(GOOD);
    try {
      const r = c.run();
      expect(r.out).toContain("Preflight passed.");
      expect(r.status).toBe(0);
      expect(r.out).not.toContain(SENTINEL);
    } finally {
      c.done();
    }
  });

  it("reports missing, empty, readable and wrongly owned secrets", () => {
    const c = checkout(GOOD);
    try {
      unlinkSync(join(c.dir, "secrets", "keyring.json"));
      writeFileSync(join(c.dir, "secrets", "database_url"), "");
      chmodSync(join(c.dir, "secrets", "app_db_password"), 0o644);
      writeFileSync(join(c.dir, "secrets", "connector", "read.pem"), "synthetic");
      chmodSync(join(c.dir, "secrets", "connector", "read.pem"), 0o644);
      const r = c.run();
      expect(r.status).toBe(1);
      expect(r.out).toContain("FAIL secrets/keyring.json is missing");
      expect(r.out).toContain("FAIL secrets/database_url is empty");
      expect(r.out).toContain("FAIL secrets/app_db_password has mode 644");
      expect(r.out).toContain("FAIL secrets/connector/read.pem has mode 644");
      const owner = spawnSync("bash", [script, c.dir], {
        encoding: "utf8",
        env: { ...process.env, PG_UID: "999", APP_UID: uid },
      });
      expect(owner.stdout).toContain("FAIL secrets/postgres_password is owned by UID");
      expect(owner.stdout).not.toContain(SENTINEL);
    } finally {
      c.done();
    }
  });

  it("rejects an unusable base URL, an unknown proxy header, inconsistent SSO and secrets in .env", () => {
    const cases: Array<[string, string]> = [
      ["APP_BASE_URL=http://tenantops.example.com\n", "must be an https:// address"],
      ["APP_BASE_URL=https://tenantops.example.com/app\n", "must not contain a path"],
      [`${GOOD}TRUST_PROXY_IP_HEADER=forwarded\n`, "unsupported value"],
      [
        `${GOOD}ENTRA_SSO_CLIENT_ID=00000000-0000-4000-8000-000000000000\n`,
        "compose.sso.yaml is not in COMPOSE_FILE",
      ],
      [`${GOOD}COMPOSE_FILE=compose.yaml:compose.sso.yaml\n`, "secrets/entra_sso_client_secret is missing"],
      [`${GOOD}ENTRA_SSO_CLIENT_SECRET=${SENTINEL}\n`, ".env contains a secret-looking value"],
    ];
    for (const [env, message] of cases) {
      const c = checkout(env);
      try {
        const r = c.run();
        expect(r.status, env).toBe(1);
        expect(r.out).toContain(message);
        expect(r.out).not.toContain(SENTINEL);
      } finally {
        c.done();
      }
    }
  });

  // Permission checks need a non-root test user (root bypasses file permissions).
  const nonRoot = userInfo().uid !== 0;

  it.runIf(nonRoot)(
    "fails on group-readable certificates and on connector entries owned by another user",
    () => {
      const c = checkout(GOOD);
      try {
        writeFileSync(join(c.dir, "secrets", "connector", "read.pfx"), "synthetic");
        chmodSync(join(c.dir, "secrets", "connector", "read.pfx"), 0o640);
        let r = c.run();
        expect(r.status).toBe(1);
        expect(r.out).toContain("FAIL secrets/connector/read.pfx has mode 640");
        chmodSync(join(c.dir, "secrets", "connector", "read.pfx"), 0o600);
        r = c.run();
        expect(r.out).toContain("OK   connector certificates: owner UID");
        const other = spawnSync("bash", [script, c.dir], {
          encoding: "utf8",
          env: { ...process.env, PG_UID: uid, APP_UID: "1000" === uid ? "1001" : "1000" },
        });
        expect(other.stdout).toMatch(/FAIL secrets\/connector\/read.pfx is owned by UID/);
      } finally {
        c.done();
      }
    },
  );

  it.runIf(nonRoot)("reports directories it cannot inspect as failures, never as OK or missing", () => {
    const c = checkout(GOOD);
    try {
      writeFileSync(join(c.dir, "secrets", "connector", "read.pfx"), "synthetic");
      chmodSync(join(c.dir, "secrets", "connector", "read.pfx"), 0o600);
      chmodSync(join(c.dir, "secrets", "connector"), 0o000);
      let r = c.run();
      expect(r.status).toBe(1);
      expect(r.out).toContain("FAIL secrets/connector/ cannot be inspected by this user; rerun with sudo");
      expect(r.out).not.toContain("OK   connector certificates");
      chmodSync(join(c.dir, "secrets", "connector"), 0o700);

      // A subdirectory that cannot be listed makes the listing incomplete: a failure.
      mkdirSync(join(c.dir, "secrets", "connector", "old"), { mode: 0o700 });
      chmodSync(join(c.dir, "secrets", "connector", "old"), 0o000);
      r = c.run();
      expect(r.status).toBe(1);
      expect(r.out).toContain("cannot be listed completely");
      expect(r.out).not.toContain("OK   connector certificates");
      chmodSync(join(c.dir, "secrets", "connector", "old"), 0o700);

      // The secrets directory without search permission: nothing is reported missing or OK.
      chmodSync(join(c.dir, "secrets"), 0o600);
      r = c.run();
      expect(r.status).toBe(1);
      expect(r.out).toContain("FAIL secrets/ cannot be inspected by this user");
      expect(r.out).not.toMatch(/is missing|OK {3}secrets\/\w/);
      chmodSync(join(c.dir, "secrets"), 0o700);
    } finally {
      c.done();
    }
  });

  it("fails when the secrets directory is accessible by group or others", () => {
    const c = checkout(GOOD);
    try {
      chmodSync(join(c.dir, "secrets"), 0o750);
      const r = c.run();
      expect(r.status).toBe(1);
      expect(r.out).toContain("FAIL secrets/ has mode 750");
      expect(r.out).not.toContain(SENTINEL);
    } finally {
      c.done();
    }
  });
});
