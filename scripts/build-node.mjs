// Bundles the worker, CLI and worker healthcheck into dist/ for the production image.
import { build } from "esbuild";

await build({
  entryPoints: {
    worker: "src/worker/main.ts",
    cli: "src/cli/main.ts",
    "worker-health": "src/worker/healthcheck.ts",
  },
  outdir: "dist",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  sourcemap: true,
  outExtension: { ".js": ".mjs" },
  alias: { "@": "./src" },
  // Native or heavy runtime packages stay as node_modules dependencies.
  external: [
    "@node-rs/argon2",
    "postgres",
    "@azure/msal-node",
    "nodemailer",
    "embedded-postgres",
    "server-only",
    "@anthropic-ai/sdk",
    "openai",
    "@google/genai",
    "ollama",
    "@modelcontextprotocol/sdk",
    "qrcode",
  ],
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  logLevel: "info",
});
