import { hash, verify } from "@node-rs/argon2";

/**
 * Argon2id with the OWASP Password Storage Cheat Sheet minimum configuration
 * (m=19 MiB, t=2, p=1). Parameters are encoded in each hash, so they can be raised later and
 * old hashes rehashed on successful login (see needsRehash).
 */
const ARGON2ID = 2; // Algorithm.Argon2id (const enum in @node-rs/argon2 typings)
export const PASSWORD_PARAMS = {
  algorithm: ARGON2ID,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
} as const;

export const PASSWORD_MIN = 12;
export const PASSWORD_MAX = 256;

export async function hashPassword(password: string): Promise<string> {
  return hash(password, PASSWORD_PARAMS as never);
}

export async function verifyPassword(stored: string, password: string): Promise<boolean> {
  try {
    return await verify(stored, password);
  } catch {
    return false;
  }
}

export function needsRehash(stored: string): boolean {
  return !stored.startsWith(
    `$argon2id$v=19$m=${PASSWORD_PARAMS.memoryCost},t=${PASSWORD_PARAMS.timeCost},p=${PASSWORD_PARAMS.parallelism}$`,
  );
}

// Used to equalize timing when the account does not exist.
let dummyHash: Promise<string> | undefined;
export async function burnPasswordCheck(password: string): Promise<void> {
  dummyHash ??= hashPassword("tenantops-dummy-password-for-timing");
  await verifyPassword(await dummyHash, password);
}

/** Returns a reason key when the password is unacceptable, otherwise null. */
export function passwordProblem(password: string, email?: string): string | null {
  if (typeof password !== "string") return "password_invalid";
  if (password.length < PASSWORD_MIN) return "password_too_short";
  if (password.length > PASSWORD_MAX) return "password_too_long";
  if (
    email &&
    password.toLowerCase().includes(email.split("@")[0]!.toLowerCase()) &&
    email.split("@")[0]!.length >= 4
  )
    return "password_contains_email";
  if (/^(.)\1+$/.test(password)) return "password_too_simple";
  return null;
}
