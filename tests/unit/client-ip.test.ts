import { afterEach, describe, expect, it, vi } from "vitest";

// Client IP for rate limits comes only from the one header the operator configured for the
// deployment topology. Headers a client can set itself must not change it.
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => undefined }),
}));

const SYNTHETIC_ENV = {
  APP_BASE_URL: "https://tenantops.example.com",
  DATABASE_URL: "postgres://tenantops_app:synthetic@127.0.0.1:1/tenantops",
  TENANTOPS_ROOT_KEY_FILE: "/nonexistent/synthetic-keyring.json",
};

async function ipWith(mode: string, headers: Record<string, string>) {
  for (const [k, v] of Object.entries(SYNTHETIC_ENV)) process.env[k] ??= v;
  process.env.TRUST_PROXY_IP_HEADER = mode;
  const { resetConfigForTests } = await import("../../src/server/config");
  resetConfigForTests();
  const { clientIpFrom } = await import("../../src/server/http/context");
  return clientIpFrom(new Headers(headers));
}

describe("client IP from a trusted proxy header", () => {
  const saved = Object.fromEntries(
    [...Object.keys(SYNTHETIC_ENV), "TRUST_PROXY_IP_HEADER"].map((k) => [k, process.env[k]]),
  );
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const spoofed = {
    "x-forwarded-for": "203.0.113.7",
    "x-real-ip": "203.0.113.8",
    "cf-connecting-ip": "203.0.113.9",
  };

  it("ignores every forwarding header when no proxy is trusted", async () => {
    expect(await ipWith("none", spoofed)).toBeNull();
  });

  it("reads only the configured header", async () => {
    expect(await ipWith("cf-connecting-ip", spoofed)).toBe("203.0.113.9");
    expect(await ipWith("x-real-ip", spoofed)).toBe("203.0.113.8");
  });

  it("uses the entry appended by the trusted proxy, not a client-supplied first entry", async () => {
    expect(await ipWith("x-forwarded-for", { "x-forwarded-for": "198.51.100.1, 203.0.113.7" })).toBe(
      "203.0.113.7",
    );
  });

  it("rejects values that are not an address", async () => {
    expect(await ipWith("x-real-ip", { "x-real-ip": "203.0.113.8; drop" })).toBeNull();
    expect(await ipWith("x-forwarded-for", { "x-forwarded-for": "198.51.100.1, <script>" })).toBeNull();
  });
});
