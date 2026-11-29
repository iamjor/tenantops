import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

/**
 * Envelope encryption for sensitive configuration (AI provider keys, TOTP seeds, connector secrets).
 *
 * The key ring lives in a separately mounted file (TENANTOPS_ROOT_KEY_FILE), never in the database
 * or the browser. Format:
 *   { "active": "2", "keys": { "1": "<base64 32 bytes>", "2": "<base64 32 bytes>" } }
 *
 * Ciphertext format: "tok1.<keyId>.<iv>.<ciphertext>.<tag>" (base64url parts), AES-256-GCM via
 * node:crypto (OpenSSL). The caller supplies associated data that binds a ciphertext to its record,
 * so a value copied into a different row or purpose fails to decrypt.
 */
const keyRingSchema = z.object({
  active: z.string().regex(/^[0-9]{1,6}$/),
  keys: z.record(z.string().regex(/^[0-9]{1,6}$/), z.string()),
});

export type KeyRing = { active: string; keys: Map<string, Buffer> };

export function parseKeyRing(json: string): KeyRing {
  const data = keyRingSchema.parse(JSON.parse(json));
  const keys = new Map<string, Buffer>();
  for (const [id, b64] of Object.entries(data.keys)) {
    const buf = Buffer.from(b64, "base64");
    if (buf.length !== 32) throw new Error(`Key ${id} must be 32 bytes`);
    keys.set(id, buf);
  }
  if (!keys.has(data.active)) throw new Error("Active key id is not present in key ring");
  return { active: data.active, keys };
}

let ring: KeyRing | undefined;

export function loadKeyRing(path = process.env.TENANTOPS_ROOT_KEY_FILE): KeyRing {
  if (!path) throw new Error("TENANTOPS_ROOT_KEY_FILE is not configured");
  ring ??= parseKeyRing(readFileSync(path, "utf8"));
  return ring;
}

export function resetKeyRingForTests(): void {
  ring = undefined;
}

const b64u = (b: Buffer) => b.toString("base64url");

export function encryptWith(kr: KeyRing, plaintext: string, aad: string): string {
  const key = kr.keys.get(kr.active)!;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return ["tok1", kr.active, b64u(iv), b64u(ct), b64u(cipher.getAuthTag())].join(".");
}

export function decryptWith(kr: KeyRing, envelope: string, aad: string): string {
  const parts = envelope.split(".");
  if (parts.length !== 5 || parts[0] !== "tok1") throw new Error("Unsupported ciphertext format");
  const [, kid, iv, ct, tag] = parts as [string, string, string, string, string];
  const key = kr.keys.get(kid);
  if (!key) throw new Error(`Key ${kid} is not available in the key ring`);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([decipher.update(Buffer.from(ct, "base64url")), decipher.final()]).toString("utf8");
}

export function keyIdOf(envelope: string): string | undefined {
  const parts = envelope.split(".");
  return parts[0] === "tok1" ? parts[1] : undefined;
}

export const encrypt = (plaintext: string, aad: string) => encryptWith(loadKeyRing(), plaintext, aad);
export const decrypt = (envelope: string, aad: string) => decryptWith(loadKeyRing(), envelope, aad);

/** Generates a new key ring JSON or adds a new active key to an existing one. */
export function generateKeyRingJson(existing?: string): string {
  const data = existing
    ? keyRingSchema.parse(JSON.parse(existing))
    : { active: "0", keys: {} as Record<string, string> };
  const next = String(Math.max(0, ...Object.keys(data.keys).map(Number)) + 1);
  data.keys[next] = randomBytes(32).toString("base64");
  data.active = next;
  return JSON.stringify(data, null, 2) + "\n";
}
