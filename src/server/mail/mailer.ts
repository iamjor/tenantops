import nodemailer from "nodemailer";
import { config } from "../config";
import { log } from "../log";

/** True only when SMTP is configured. Recovery UI shows an honest unavailable state otherwise. */
export function emailDeliveryAvailable(): boolean {
  const c = config();
  return Boolean(c.smtpUrl && c.SMTP_FROM) && process.env.NODE_ENV !== "test";
}

/**
 * Sends a plain-text message. Callers must not include secrets other than the single-use link
 * intended for the recipient. The link is never logged.
 */
export async function sendMail(to: string, subject: string, text: string): Promise<boolean> {
  if (!emailDeliveryAvailable()) return false;
  const c = config();
  try {
    const transport = nodemailer.createTransport(c.smtpUrl!);
    await transport.sendMail({ from: c.SMTP_FROM, to, subject, text });
    return true;
  } catch (e) {
    log("warn", "mail_send_failed", { error: e instanceof Error ? e.name : "unknown" });
    return false;
  }
}
