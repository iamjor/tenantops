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
  rekey                                       re-encrypt stored secrets with the active key
  create-workspace --name N --mode demo|live  create a workspace
  load-demo --workspace ID                    load synthetic demo inventory into a demo workspace
  check-config                                validate configuration without starting services`;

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
        const { rekeyAll } = await import("../server/crypto/rekey");
        const n = await rekeyAll();
        console.log(`Re-encrypted ${n} values with the active key.`);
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
