import { describe, expect, it } from "vitest";
import { newTotpSecret, totpForTests, verifyTotp } from "@/server/auth/totp";

describe("TOTP", () => {
  it("accepts a current code once and rejects replay of the same step", () => {
    const s = newTotpSecret();
    const now = Date.UTC(2026, 10, 18, 12, 0, 10);
    const code = totpForTests(s, now);
    const step = verifyTotp(s, code, null, now);
    expect(step).toBe(Math.floor(now / 30000));
    expect(verifyTotp(s, code, step, now)).toBeNull();
  });
  it("tolerates one step of clock drift but not more", () => {
    const s = newTotpSecret();
    const now = Date.UTC(2026, 10, 18, 12, 0, 10);
    expect(verifyTotp(s, totpForTests(s, now - 30000), null, now)).not.toBeNull();
    expect(verifyTotp(s, totpForTests(s, now - 90000), null, now)).toBeNull();
    expect(verifyTotp(s, "12345", null, now)).toBeNull();
  });
});
