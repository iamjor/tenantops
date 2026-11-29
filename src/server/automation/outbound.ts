import http from "node:http";
import https from "node:https";
import dns from "node:dns";
import net from "node:net";
import { config } from "../config";
import { DomainError } from "../errors";

/**
 * Outbound HTTP for automation connections (n8n webhooks). Defences:
 * - Only origins an operator listed (AUTOMATION_ALLOWED_ORIGINS, https, public addresses only, or
 *   AUTOMATION_PRIVATE_ORIGINS, which may resolve to private addresses) are reachable, checked at
 *   every request. Paths come from stored bindings, never from a run request.
 * - Address checks run inside the DNS lookup of the actual connection, so a hostname that
 *   re-resolves to an internal address between check and connect (DNS rebinding) is refused.
 * - Redirects are never followed, TLS certificates are verified, bodies and responses are bounded.
 * - The result says whether the request may have reached the server, so callers can tell a safe
 *   failure (nothing sent) from an uncertain outcome (sent, no reliable answer).
 */

export type OriginRule = { origin: string; allowPrivate: boolean };

export function originRule(origin: string): OriginRule {
  let u: URL;
  try {
    u = new URL(origin);
  } catch {
    throw new DomainError("validation_failed", "invalid_origin", {
      reason: "invalid_origin",
      field: "baseUrl",
    });
  }
  const o = u.origin;
  const c = config();
  if (c.automationPrivateOrigins.includes(o)) return { origin: o, allowPrivate: true };
  if (c.automationAllowedOrigins.includes(o) && u.protocol === "https:")
    return { origin: o, allowPrivate: false };
  throw new DomainError("validation_failed", "origin_not_allowed", {
    reason: "origin_not_allowed",
    field: "baseUrl",
  });
}

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;
}
function inV4(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (v4ToInt(ip) & mask) === (v4ToInt(base) & mask);
}

/** Loopback, private, link-local, CGNAT, unspecified, multicast and IPv6 local ranges. */
export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) {
    return [
      ["0.0.0.0", 8],
      ["10.0.0.0", 8],
      ["100.64.0.0", 10],
      ["127.0.0.0", 8],
      ["169.254.0.0", 16],
      ["172.16.0.0", 12],
      ["192.168.0.0", 16],
      ["224.0.0.0", 4],
      ["240.0.0.0", 4],
    ].some(([b, n]) => inV4(ip, b as string, n as number));
  }
  if (net.isIPv6(ip)) {
    const x = ip.toLowerCase();
    if (x === "::" || x === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(x);
    if (mapped) return isPrivateAddress(mapped[1]!);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(x);
  }
  return true;
}

export class OutboundError extends Error {
  constructor(
    readonly code:
      | "resolved_private_address"
      | "connect_failed"
      | "tls_failed"
      | "timeout"
      | "response_too_large"
      | "cancelled",
    /** True when request bytes may have reached the server. */
    readonly sent: boolean,
  ) {
    super(code);
  }
}

export type OutboundResponse = { status: number; contentType: string; body: string };

export function guardedRequest(opts: {
  url: string;
  method: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
  maxBytes: number;
  allowPrivate: boolean;
  signal?: AbortSignal;
}): Promise<OutboundResponse> {
  const u = new URL(opts.url);
  const lib = u.protocol === "https:" ? https : http;
  if (
    net.isIP(u.hostname.replace(/^\[|\]$/g, "")) &&
    !opts.allowPrivate &&
    isPrivateAddress(u.hostname.replace(/^\[|\]$/g, ""))
  )
    return Promise.reject(new OutboundError("resolved_private_address", false));
  const lookup: net.LookupFunction = (hostname, options, cb) => {
    dns.lookup(hostname, { all: true, family: 0 }, (err, addrs) => {
      if (err) return cb(err, "", 0);
      const list = addrs as dns.LookupAddress[];
      if (!list.length) return cb(new Error("no_address"), "", 0);
      if (!opts.allowPrivate && list.some((a) => isPrivateAddress(a.address)))
        return cb(new OutboundError("resolved_private_address", false), "", 0);
      if ((options as dns.LookupAllOptions).all)
        return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, list);
      cb(null, list[0]!.address, list[0]!.family);
    });
  };
  return new Promise((resolve, reject) => {
    let sent = false;
    let settled = false;
    const fail = (e: OutboundError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.destroy();
      reject(e);
    };
    const req = lib.request(
      {
        method: opts.method,
        hostname: u.hostname,
        port: u.port || undefined,
        path: `${u.pathname}${u.search}`,
        headers: {
          ...(opts.headers ?? {}),
          ...(opts.body !== undefined ? { "content-length": Buffer.byteLength(opts.body).toString() } : {}),
        },
        lookup,
        // A fresh connection per request: every request repeats the DNS policy check, and a
        // reused socket cannot hide whether this request reached the server.
        agent: false,
        // Certificate verification stays on; no insecure flags.
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > opts.maxBytes) return fail(new OutboundError("response_too_large", true));
          chunks.push(c);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve({
            status: res.statusCode ?? 0,
            contentType: String(res.headers["content-type"] ?? ""),
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", () => fail(new OutboundError("connect_failed", true)));
      },
    );
    const timer = setTimeout(() => fail(new OutboundError("timeout", sent)), opts.timeoutMs);
    opts.signal?.addEventListener("abort", () => fail(new OutboundError("cancelled", sent)), { once: true });
    req.on("socket", (s) => {
      if (!s.connecting) sent = true;
      s.once(u.protocol === "https:" ? "secureConnect" : "connect", () => {
        sent = true;
      });
    });
    req.on("finish", () => {
      sent = true;
    });
    req.on("error", (e) => {
      if (e instanceof OutboundError) return fail(e);
      const code = (e as NodeJS.ErrnoException).code ?? "";
      if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/.test(code) || /certificate/i.test(e.message))
        return fail(new OutboundError("tls_failed", false));
      fail(new OutboundError("connect_failed", sent));
    });
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}
