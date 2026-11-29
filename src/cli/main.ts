/**
 * TenantOps operator CLI. Runs inside the web or worker container:
 *   node dist/cli.mjs <command> [--flag value]
 * Commands print single-use links to the terminal only; nothing secret is logged or stored in plain text.
 */
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { runMigrations } from "./migrate";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

function need(name: string): string {
  const v = arg(name);
  if (!v) throw new Error(`--${name} is required`);
  return v;
}

const HELP = `TenantOps CLI
  migrate                                     apply database migrations and runtime grants
  bootstrap-admin --email E --name N          create the first admin (refuses if any admin exists)
  reset-link --email E                        print a single-use password reset link (local accounts)
  reset-mfa --email E                         clear a lost second factor (audited, ends sessions)
  generate-key --file PATH                    create a key ring, or add a new active key to it
  rekey [--check]                             re-encrypt stored secrets with the active key (--check: count only)
  create-workspace --name N --mode demo|live  create a workspace
  load-demo --workspace ID                    load synthetic demo inventory into a demo workspace
  check-config                                validate configuration without starting services
  recovery-manifest --out PATH                record row counts, schema and key-ring readability for a backup
  verify-restore --expect PATH                compare a restored database with its manifest, probe privileges
  check-mfa --email E                         check one TOTP code (from stdin) against a restored seed, read-only
  check-deployment                            probe runtime database privileges and key-ring readability, read-only`;

async function main() {
  const cmd = process.argv[2];
  process.env.TENANTOPS_PROCESS ??= "cli";
  switch (cmd) {
    case "migrate":
      await runMigrations();
      console.log("Migrations applied.");
      return;
    case "generate-key": {
      const { generateKeyRingJson } = await import("../server/crypto/keyring");
      const file = need("file");
      const next = generateKeyRingJson(existsSync(file) ? readFileSync(file, "utf8") : undefined);
      writeFileSync(file, next, { mode: 0o600 });
      chmodSync(file, 0o600);
      console.log(
        `Key ring written to ${file}. Active key: ${JSON.parse(next).active}. Run "rekey" after adding a key.`,
      );
      return;
    }
    case "check-config": {
      const { loadConfig } = await import("../server/config");
      const { loadKeyRing } = await import("../server/crypto/keyring");
      loadConfig();
      loadKeyRing();
      console.log("Configuration OK.");
      return;
    }
  }
  const { closeDb } = await import("../server/db/client");
  try {
    switch (cmd) {
      case "bootstrap-admin": {
        const { bootstrapAdmin } = await import("../server/auth/service");
        const link = await bootstrapAdmin(need("email"), need("name"));
        console.log(
          "Admin account created. Open this single-use link within 30 minutes to set the password:",
        );
        console.log(link);
        console.log("After setting the password, sign in and enroll an authenticator (required for admins).");
        return;
      }
      case "reset-link": {
        const { createCliResetLink } = await import("../server/auth/service");
        console.log(await createCliResetLink(need("email")));
        console.log("Valid for 30 minutes, single use. MFA remains required at the next sign-in.");
        return;
      }
      case "reset-mfa": {
        const { operatorResetMfa } = await import("../server/auth/service");
        await operatorResetMfa(need("email"));
        console.log("Second factor cleared and sessions ended. The user must enroll again at next sign-in.");
        return;
      }
      case "rekey": {
        const { rekeyAll, rekeyCheck } = await import("../server/crypto/rekey");
        if (process.argv.includes("--check")) {
          // Read-only: counts per encrypted column, no value is changed or printed.
          const r = await rekeyCheck();
          console.log(`Active key: ${r.activeKey}`);
          for (const [name, c] of Object.entries(r.columns))
            console.log(
              `${name}: ${c.total} values, ${c.active} under the active key, ${c.total - c.readable} unreadable`,
            );
          return;
        }
        const r = await rekeyAll();
        for (const [name, c] of Object.entries(r.columns))
          console.log(
            `${name}: re-encrypted ${c.reencrypted}, ${c.total - c.active} still under another key, ${c.total - c.readable} unreadable`,
          );
        console.log(
          `Re-encrypted ${r.reencrypted} values. Remaining under other keys: ${r.remaining}. Unreadable: ${r.unreadable}.`,
        );
        if (r.remaining > 0 || r.unreadable > 0) {
          console.log("Keep every old key in the key ring until both counts are 0.");
          process.exitCode = 1;
        } else console.log("No value uses an older key. An old key may be removed after a verified backup.");
        return;
      }
      case "recovery-manifest": {
        // No secret or row content: counts, hashes and readability only. Stored with the backup.
        // "--out -" prints the manifest to stdout (for capture from a container); the summary goes to stderr.
        const out = need("out");
        if (out !== "-" && existsSync(out)) throw new Error(`${out} already exists; choose a new file`);
        const { recoveryManifest } = await import("../server/ops/recovery");
        const m = await recoveryManifest();
        if (out === "-") process.stdout.write(JSON.stringify(m, null, 2) + "\n");
        else writeFileSync(out, JSON.stringify(m, null, 2) + "\n", { mode: 0o600, flag: "wx" });
        const unreadable = Object.values(m.envelopes).reduce((n, e) => n + e.total - e.readable, 0);
        console.error(
          `Manifest: ${Object.keys(m.tables).length} tables, ${unreadable} encrypted values unreadable with this key ring.`,
        );
        if (unreadable > 0) process.exitCode = 1;
        return;
      }
      case "verify-restore": {
        const { recoveryManifest, compareManifests, probeRuntimePrivileges } =
          await import("../server/ops/recovery");
        const expected = JSON.parse(readFileSync(need("expect"), "utf8"));
        const diffs = compareManifests(expected, await recoveryManifest());
        const probes = await probeRuntimePrivileges();
        for (const d of diffs) console.log(`MISMATCH ${d}`);
        for (const p of probes)
          console.log(`${p.ok ? "OK" : "FAIL"} ${p.probe}: expected ${p.expected}, got ${p.outcome}`);
        const failed = diffs.length + probes.filter((p) => !p.ok).length;
        console.log(failed === 0 ? "Restore verified." : `Restore NOT verified: ${failed} problem(s).`);
        if (failed > 0) process.exitCode = 1;
        return;
      }
      case "check-deployment": {
        // Read-only: privilege probes run in rolled-back transactions; envelopes are counted only.
        const { probeRuntimePrivileges } = await import("../server/ops/recovery");
        const { scanEnvelopes } = await import("../server/crypto/envelopes");
        const { loadKeyRing } = await import("../server/crypto/keyring");
        let failed = 0;
        for (const p of await probeRuntimePrivileges()) {
          console.log(`${p.ok ? "OK" : "FAIL"} ${p.probe}: expected ${p.expected}, got ${p.outcome}`);
          if (!p.ok) failed++;
        }
        for (const [name, e] of Object.entries(await scanEnvelopes(loadKeyRing()))) {
          const bad = e.total - e.readable;
          console.log(
            `${bad === 0 ? "OK" : "FAIL"} ${name}: ${e.readable} of ${e.total} encrypted values open with the key ring`,
          );
          if (bad) failed++;
        }
        console.log(failed === 0 ? "Deployment checks passed." : `Deployment checks failed: ${failed}.`);
        if (failed) process.exitCode = 1;
        return;
      }
      case "check-mfa": {
        // The code comes from stdin so it never appears in the process list or shell history.
        const code = readFileSync(0, "utf8").split("\n")[0]!.trim();
        const { checkRestoredMfa } = await import("../server/ops/recovery");
        const r = await checkRestoredMfa(need("email"), code);
        const text = {
          accepted: "OK second factor: the restored seed opens and the code is valid.",
          rejected:
            "FAIL second factor: the seed opens but the code is not valid (check the code and the clock).",
          unreadable: "FAIL second factor: the seed does not open with this key ring (nothing was changed).",
          not_enrolled: "FAIL second factor: no local account with an enrolled authenticator has this email.",
        }[r];
        console.log(text);
        if (r !== "accepted") process.exitCode = 1;
        return;
      }
      case "create-workspace": {
        const { createWorkspace } = await import("../server/workspace/service");
        const mode = need("mode");
        if (mode !== "demo" && mode !== "live") throw new Error("--mode must be demo or live");
        const ws = await createWorkspace({ kind: "system", label: "cli" }, { name: need("name"), mode });
        console.log(`Workspace ${ws.id} created (${mode}).`);
        return;
      }
      case "load-demo": {
        const { loadDemoData } = await import("../server/demo/load");
        await loadDemoData(need("workspace"));
        console.log("Synthetic demo inventory loaded.");
        return;
      }
      default:
        console.log(HELP);
        if (cmd && cmd !== "help") process.exitCode = 2;
    }
  } finally {
    await closeDb();
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
