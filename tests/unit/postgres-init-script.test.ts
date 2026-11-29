import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// A checkout or export made under a restrictive umask leaves docker/postgres/01-app-role.sh at
// mode 0700, owned by the host user, which the postgres user (UID 999) cannot read. The postgres
// service therefore mounts it at a staging path and installs it with mode 0755 before the official
// entrypoint runs. This test reads compose.yaml and runs that exact command against a 0700 file.
const compose = readFileSync(resolve(__dirname, "../../compose.yaml"), "utf8");
const service = (() => {
  const start = compose.indexOf("  tenantops-postgres:\n");
  const next = compose.slice(start + 1).search(/\n {2}[a-z][\w-]*:\n/);
  return compose.slice(start, next < 0 ? undefined : start + 1 + next);
})();
const list = (key: string) => {
  const m = new RegExp(`\\n {4}${key}:\\n((?: {6}- .*\\n)+)`).exec(service);
  return m
    ? m[1]!
        .split("\n")
        .filter(Boolean)
        .map((l) => l.replace(/^ {6}- /, ""))
    : [];
};

describe("postgres init script installation", () => {
  it("mounts the script at a staging path, never directly into the init directory", () => {
    expect(service).toContain("./docker/postgres/01-app-role.sh:/tenantops-init/01-app-role.sh:ro");
    expect(service).not.toMatch(/:\/docker-entrypoint-initdb\.d/);
    expect(list("entrypoint").slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(service).toContain('command: ["postgres"]');
  });

  it("installs a 0700 script as 0755 under umask 077 and hands the command to the entrypoint", () => {
    const [, , script, argv0] = list("entrypoint");
    expect(argv0).toBe("tenantops-postgres");
    const dir = mkdtempSync(join(tmpdir(), "tenantops-pg-init-"));
    try {
      const staging = join(dir, "tenantops-init");
      const initdb = join(dir, "initdb");
      const bin = join(dir, "bin");
      for (const d of [staging, initdb, bin]) mkdirSync(d);
      writeFileSync(join(staging, "01-app-role.sh"), "#!/bin/sh\necho synthetic\n");
      chmodSync(join(staging, "01-app-role.sh"), 0o700);
      writeFileSync(
        join(bin, "docker-entrypoint.sh"),
        `#!/bin/sh\necho "args=$*"\necho "mode=$(stat -c %a ${initdb}/01-app-role.sh)"\n`,
      );
      chmodSync(join(bin, "docker-entrypoint.sh"), 0o755);
      // Compose interpolation turns $$ into $; paths are redirected into the temporary directory.
      const cmd = script!
        .replaceAll("$$", "$")
        .replaceAll("/tenantops-init", staging)
        .replaceAll("/docker-entrypoint-initdb.d", initdb);
      const r = spawnSync(
        "sh",
        ["-c", `umask 077; sh -c '${cmd.replaceAll("'", "'\\''")}' "$0" "$@"`, argv0!, "postgres"],
        {
          env: { NODE_ENV: "test", PATH: `${bin}:${process.env.PATH}` },
          encoding: "utf8",
        },
      );
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      expect(r.stdout).toContain("args=postgres");
      expect(r.stdout).toContain("mode=755");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
