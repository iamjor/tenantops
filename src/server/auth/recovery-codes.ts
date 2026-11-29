import { randomBytes } from "node:crypto";
import { hashPassword, verifyPassword } from "./password";

// Crockford-style alphabet without ambiguous characters.
const ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ23456789";

/** Ten single-use codes, 10 characters each (~49 bits). Shown once; stored only as Argon2id verifiers. */
export function generateRecoveryCodes(count = 10): string[] {
  return Array.from({ length: count }, () => {
    const bytes = randomBytes(10);
    const chars = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
    return `${chars.slice(0, 5)}-${chars.slice(5)}`;
  });
}

export function normalizeRecoveryCode(code: string): string {
  const c = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return c.length === 10 ? `${c.slice(0, 5)}-${c.slice(5)}` : c;
}

export async function hashRecoveryCodes(codes: string[]): Promise<string[]> {
  return Promise.all(codes.map((c) => hashPassword(normalizeRecoveryCode(c))));
}

/** Returns the index of the matching unused verifier, or -1. */
export async function matchRecoveryCode(code: string, verifiers: string[]): Promise<number> {
  const normalized = normalizeRecoveryCode(code);
  if (!/^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(normalized)) return -1;
  for (let i = 0; i < verifiers.length; i++) {
    if (await verifyPassword(verifiers[i]!, normalized)) return i;
  }
  return -1;
}
