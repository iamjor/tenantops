import { beforeAll, describe, expect, it } from "vitest";
import { Pseudonymizer, untrusted } from "@/server/ai/sanitize";
import { resolveEndpoint } from "@/server/ai/endpoints";
import { TOOLS } from "@/server/ai/tools";
import { resetConfigForTests } from "@/server/config";

beforeAll(() => {
  Object.assign(process.env, {
    APP_BASE_URL: "http://127.0.0.1:3999",
    DATABASE_URL: "postgres://x@127.0.0.1/x",
    TENANTOPS_ROOT_KEY_FILE: "/dev/null",
    AI_ALLOWED_PRIVATE_ENDPOINTS: "ollama:11434",
  });
  resetConfigForTests();
});

describe("AI data minimization", () => {
  it("pseudonymizes identifiers consistently and rehydrates for display", () => {
    const p = new Pseudonymizer("salt");
    const a = p.upn("alex@contoso.example");
    expect(a).toMatch(/^User-[0-9a-f]{6}$/);
    expect(p.upn("ALEX@contoso.example")).toBe(a);
    const text = p.text(
      "Login from 203.0.113.5 by bob@contoso.example to https://contoso.sharepoint.com/sites/x id 11111111-1111-4111-8111-111111111111 key sk-abcdefghijklmnop",
    );
    expect(text).not.toMatch(/203\.0\.113\.5|bob@|sharepoint\.com|11111111-|sk-abc/);
    expect(p.rehydrate(`${a} is inactive`)).toBe("alex@contoso.example is inactive");
  });
  it("allows only explicitly approved categories in extended mode", () => {
    const p = new Pseudonymizer("s", { mode: "extended", includeCategories: ["names"] });
    expect(p.name("User", "Alex Example")).toBe("Alex Example");
    expect(p.upn("alex@contoso.example")).toMatch(/^User-/);
  });
  it("wraps tool output as untrusted data", () => {
    expect(JSON.parse(untrusted({ a: 1 })).note).toMatch(/untrusted/i);
  });
});

describe("AI endpoint policy (SSRF)", () => {
  it("allows vendor hosts over HTTPS only", () => {
    expect(resolveEndpoint("openai", null)).toBe("https://api.openai.com/v1");
    expect(() => resolveEndpoint("openai", "https://attacker.example/v1")).toThrow();
    expect(() => resolveEndpoint("anthropic", "http://api.anthropic.com")).toThrow();
    expect(() => resolveEndpoint("openrouter", "https://user:pw@openrouter.ai/api/v1")).toThrow();
  });
  it("allows Ollama only on operator-approved host:port", () => {
    expect(resolveEndpoint("ollama", "http://ollama:11434")).toBe("http://ollama:11434");
    expect(() => resolveEndpoint("ollama", "http://169.254.169.254:80")).toThrow();
    expect(() => resolveEndpoint("ollama", "http://ollama:8080")).toThrow();
    expect(() => resolveEndpoint("ollama", null)).toThrow();
  });
});

describe("assistant and MCP tool registry", () => {
  it("contains no approval, execution, shell, HTTP or SQL tools", () => {
    const names = TOOLS.map((t) => t.name);
    for (const n of names) expect(n).not.toMatch(/approve|execute|shell|http|sql|script|secret|delete/);
    expect(names).toContain("prepare_cleanup_preview");
  });
});
