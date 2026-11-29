// Test-only egress guard for the isolated E2E web servers and worker (loaded with --import by
// scripts/e2e-server.mjs; never part of the application build). Inside those Node processes, every
// TCP or TLS connection through node:net to a host other than loopback fails before DNS or
// connect, so the app cannot reach a real Microsoft, AI provider or other service from a test,
// even if a test enables a public provider with a synthetic key. Blocked attempts are logged with
// the host name only.
//
// Boundary: this is an in-process guard, not a firewall. It does not cover the Playwright browser,
// the test runner, the seed and migration steps, child processes that do not inherit the Node
// flags (for example pwsh), raw sockets outside node:net, or any other traffic on the host. Real
// isolation needs a network-level control (a container without network or a host firewall).
import net from "node:net";

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost", "::ffff:127.0.0.1"]);
const original = net.Socket.prototype.connect;

function targetHost(args) {
  // Internal callers pass one pre-normalized array: [options, callback].
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first && typeof first === "object") {
    if (first.path) return null; // Unix socket or named pipe
    return String(first.host ?? "localhost");
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return null; // IPC path
  const host = Array.isArray(args[0]) ? undefined : args[1];
  return typeof host === "string" ? host : "localhost";
}

net.Socket.prototype.connect = function guardedConnect(...args) {
  const host = targetHost(args);
  if (host !== null && !LOOPBACK.has(host.toLowerCase().replace(/^\[|\]$/g, ""))) {
    const err = Object.assign(new Error(`e2e egress guard: blocked connection to ${host}`), {
      code: "E2E_EGRESS_BLOCKED",
    });
    console.error(JSON.stringify({ level: "warn", msg: "e2e_egress_blocked", host }));
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return original.apply(this, args);
};
