// Isolated end-to-end run (test only). Builds the web app from a synthetic copy of the source tree
// that contains no environment or secret files, so `next build` cannot load the developer's
// .env.local. The copy lives in .e2e-isolated/app (git-ignored); node_modules resolve from the
// repository root by normal Node resolution, no symlinks. The real .env.local is never read,
// moved, overwritten or printed: only its size and modification time are compared before and after.
//
// Usage: node scripts/e2e-isolated.mjs [playwright args]
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { minimalEnv } from "./e2e-env.mjs";

const root = resolve(".");
const dest = join(root, ".e2e-isolated", "app");
// Explicit allowlist: application source and build configuration only.
const COPY = ["src", "public", "next.config.ts", "tsconfig.json", "postcss.config.mjs", "package.json"];
const FORBIDDEN = /^(\.env.*|secrets|\.data|keyring.*\.json|.*\.(pem|pfx|p12|key))$/i;

const envFiles = readdirSync(root).filter((f) => f.startsWith(".env") && f !== ".env.example");
const fingerprint = () =>
  Object.fromEntries(
    envFiles.map((f) => {
      const s = statSync(join(root, f));
      return [f, `${s.size}:${s.mtimeMs}`];
    }),
  );
const before = fingerprint();

function walk(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".next") continue;
    const p = join(dir, e.name);
    out.push({ name: e.name, path: p });
    if (e.isDirectory()) walk(p, out);
  }
  return out;
}

function run(cmd, args, opts) {
  const r = spawnSync(cmd, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", ...opts });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.status !== 0) {
    console.error(`e2e-isolated: ${cmd} ${args.join(" ")} failed with ${r.status}`);
    process.exit(r.status ?? 1);
  }
  return r.stdout ?? "";
}

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
for (const item of COPY) cpSync(join(root, item), join(dest, item), { recursive: true });
const leaked = walk(dest).filter((f) => FORBIDDEN.test(f.name));
if (leaked.length) {
  console.error(
    `e2e-isolated: refusing to build, forbidden files in the copy: ${leaked.map((f) => f.name).join(", ")}`,
  );
  process.exit(1);
}

// Minimal allowlisted environment for every child (see scripts/e2e-env.mjs); nothing integration,
// provider, proxy, database or *_FILE related is inherited from the caller.
const env = minimalEnv(process.env, { NEXT_TELEMETRY_DISABLED: "1" });
const out = run(process.execPath, [join(root, "node_modules/next/dist/bin/next"), "build"], {
  cwd: dest,
  env,
});
// Next prints "- Environments: <files>" when it loads env files. The isolated build must load none.
if (/Environments:/.test(out)) {
  console.error("e2e-isolated: next build loaded environment files; aborting");
  process.exit(1);
}
run(process.execPath, [join(root, "scripts/build-node.mjs")], { cwd: root, env });
writeFileSync(
  join(dest, ".isolation.json"),
  JSON.stringify({ builtAt: new Date().toISOString(), copied: COPY, envFilesLoaded: [] }, null, 2),
);

const pw = spawnSync(
  process.execPath,
  [join(root, "node_modules/@playwright/test/cli.js"), "test", ...process.argv.slice(2)],
  {
    cwd: root,
    stdio: "inherit",
    env: minimalEnv(process.env, { NEXT_TELEMETRY_DISABLED: "1", E2E_APP_DIR: dest }),
  },
);

const after = fingerprint();
if (JSON.stringify(before) !== JSON.stringify(after)) {
  console.error("e2e-isolated: a local environment file changed during the run");
  process.exit(1);
}
console.log(`e2e-isolated: local environment files untouched (${envFiles.length} checked)`);
process.exit(pw.status ?? 1);
