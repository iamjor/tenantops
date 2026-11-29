import { Secret, TOTP } from "otpauth";
import QRCode from "qrcode";
import { APP_NAME } from "@/lib/version";
import { decrypt, encrypt } from "../crypto/keyring";

/**
 * RFC 6238 TOTP (SHA-1, 6 digits, 30 s) for authenticator-app compatibility. Seeds are stored
 * encrypted with AAD bound to the user id. Replay protection rejects any code whose time step is
 * not greater than the last accepted step.
 */
const PERIOD = 30;

const aad = (userId: string, pending: boolean) => `totp:${pending ? "pending:" : ""}${userId}`;

export function newTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

export function encryptTotp(userId: string, base32: string, pending = false): string {
  return encrypt(base32, aad(userId, pending));
}

export function decryptTotp(userId: string, envelope: string, pending = false): string {
  return decrypt(envelope, aad(userId, pending));
}

function totp(base32: string, label: string): TOTP {
  return new TOTP({
    issuer: APP_NAME,
    label,
    algorithm: "SHA1",
    digits: 6,
    period: PERIOD,
    secret: Secret.fromBase32(base32),
  });
}

export function otpauthUri(base32: string, label: string): string {
  return totp(base32, label).toString();
}

export async function qrSvg(uri: string): Promise<string> {
  return QRCode.toString(uri, { type: "svg", errorCorrectionLevel: "M", margin: 1 });
}

/**
 * Validates a code. Returns the accepted time step, or null. `lastStep` enforces single use.
 * Allows +/- one step for clock drift.
 */
export function verifyTotp(
  base32: string,
  code: string,
  lastStep: number | null,
  now = Date.now(),
): number | null {
  const clean = code.replace(/\s+/g, "");
  if (!/^[0-9]{6}$/.test(clean)) return null;
  const counter = Math.floor(now / 1000 / PERIOD);
  const delta = totp(base32, "x").validate({
    token: clean,
    timestamp: now,
    window: 1,
    afterCounter: lastStep ?? undefined,
  });
  if (delta === null) return null;
  return counter + delta;
}

export function totpForTests(base32: string, now = Date.now()): string {
  return totp(base32, "x").generate({ timestamp: now });
}
