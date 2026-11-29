import { describe, expect, it } from "vitest";
import { csvCell, toCsv } from "@/server/export/csv";
import { redact, redactString } from "@/server/redact";
import { decryptWith, encryptWith, generateKeyRingJson, parseKeyRing } from "@/server/crypto/keyring";
import { passwordProblem } from "@/server/auth/password";
import { generateRecoveryCodes, normalizeRecoveryCode } from "@/server/auth/recovery-codes";

describe("CSV export", () => {
  it("neutralizes spreadsheet formulas and quotes special characters", () => {
    for (const v of ["=1+1", "+cmd", "-2", "@SUM(A1)", "\tx", "\rx"])
      expect(csvCell(v).replace(/^"/, "").startsWith("'")).toBe(true);
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
    expect(toCsv(["h"], [["=x"]])).toBe("h\r\n'=x\r\n");
  });
});

describe("redaction", () => {
  it("removes secrets by key and by pattern", () => {
    const out = redact({
      password: "x",
      nested: { apiKey: "y", note: "Bearer abc.def.ghi" },
      list: ["sk-ant-1234567890abcdef"],
    }) as { password: string; nested: { apiKey: string; note: string }; list: string[] };
    expect(out.password).toBe("[redacted]");
    expect(out.nested.apiKey).toBe("[redacted]");
    expect(out.nested.note).not.toContain("abc.def");
    expect(out.list[0]).toBe("[redacted-key]");
    expect(redactString("a".repeat(3000), 10)).toContain("[truncated]");
  });
});

describe("key ring envelope encryption", () => {
  it("round-trips, binds associated data and supports rotation", () => {
    const k1 = parseKeyRing(generateKeyRingJson());
    const env = encryptWith(k1, "secret value", "ai:row1");
    expect(env.startsWith("tok1.1.")).toBe(true);
    expect(decryptWith(k1, env, "ai:row1")).toBe("secret value");
    expect(() => decryptWith(k1, env, "ai:row2")).toThrow();
    const k2 = parseKeyRing(
      generateKeyRingJson(
        JSON.stringify({
          active: "1",
          keys: Object.fromEntries([...k1.keys].map(([id, b]) => [id, b.toString("base64")])),
        }),
      ),
    );
    expect(k2.active).toBe("2");
    expect(decryptWith(k2, env, "ai:row1")).toBe("secret value");
    expect(encryptWith(k2, "x", "a").startsWith("tok1.2.")).toBe(true);
  });
  it("rejects tampered ciphertext", () => {
    const k = parseKeyRing(generateKeyRingJson());
    const env = encryptWith(k, "secret", "aad");
    const parts = env.split(".");
    parts[3] = Buffer.from("tampered").toString("base64url");
    expect(() => decryptWith(k, parts.join("."), "aad")).toThrow();
  });
});

describe("password policy and recovery codes", () => {
  it("enforces length and email rules", () => {
    expect(passwordProblem("short", "a@example.com")).toBe("password_too_short");
    expect(passwordProblem("alexander-long-pass", "alexander@example.com")).toBe("password_contains_email");
    expect(passwordProblem("aaaaaaaaaaaaaaa")).toBe("password_too_simple");
    expect(passwordProblem("correct horse battery")).toBeNull();
  });
  it("generates unique normalized recovery codes", () => {
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    expect(normalizeRecoveryCode(codes[0]!.toLowerCase().replace("-", " "))).toBe(codes[0]);
  });
});
