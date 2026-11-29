import { X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { ConfidentialClientApplication } from "@azure/msal-node";

/**
 * Certificate-backed app-only credentials for Microsoft Graph via MSAL Node.
 *
 * A connection stores a certificate reference to a PFX file (used by PowerShell modules).
 * Graph uses the sibling PEM file with the same basename (private key + certificate), because
 * Node cannot read PKCS#12 natively. See docs/connector-setup.md for creating both from one key.
 * Paths were validated against TENANTOPS_SECRET_DIR when the connection was saved.
 */
export type AppCredential = { tenantId: string; clientId: string; certRef: string };

export function pemPathFor(certRef: string): string {
  return certRef.replace(/\.(pfx|p12|pem)$/i, ".pem");
}

export function pfxPasswordPathFor(certRef: string): string | null {
  const p = certRef.replace(/\.(pfx|p12|pem)$/i, ".pfx.password");
  return existsSync(p) ? p : null;
}

function loadPem(certRef: string): { privateKey: string; thumbprintSha256: string; x5c: string } {
  const pem = readFileSync(pemPathFor(certRef), "utf8");
  const key = /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA |EC )?PRIVATE KEY-----/.exec(
    pem,
  )?.[0];
  const certPem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem)?.[0];
  if (!key || !certPem) throw new Error("Certificate PEM must contain a private key and certificate");
  const cert = new X509Certificate(certPem);
  if (new Date(cert.validTo).getTime() < Date.now()) throw new Error("Connector certificate has expired");
  return {
    privateKey: key,
    thumbprintSha256: cert.fingerprint256.replace(/:/g, ""),
    x5c: certPem.replace(/-----(BEGIN|END) CERTIFICATE-----|\s/g, ""),
  };
}

export function certificateInfo(certRef: string): { notAfter: string; thumbprintSha1: string } | null {
  try {
    const pem = readFileSync(pemPathFor(certRef), "utf8");
    const certPem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(pem)?.[0];
    if (!certPem) return null;
    const c = new X509Certificate(certPem);
    return { notAfter: new Date(c.validTo).toISOString(), thumbprintSha1: c.fingerprint.replace(/:/g, "") };
  } catch {
    return null;
  }
}

const apps = new Map<string, ConfidentialClientApplication>();

export async function acquireGraphToken(cred: AppCredential): Promise<string> {
  const key = `${cred.tenantId}:${cred.clientId}:${cred.certRef}`;
  let app = apps.get(key);
  if (!app) {
    const c = loadPem(cred.certRef);
    app = new ConfidentialClientApplication({
      auth: {
        clientId: cred.clientId,
        authority: `https://login.microsoftonline.com/${cred.tenantId}`,
        clientCertificate: { thumbprintSha256: c.thumbprintSha256, privateKey: c.privateKey, x5c: c.x5c },
      },
      system: { loggerOptions: { piiLoggingEnabled: false, loggerCallback: () => {} } },
    });
    apps.set(key, app);
  }
  const result = await app.acquireTokenByClientCredential({
    scopes: ["https://graph.microsoft.com/.default"],
  });
  if (!result?.accessToken) throw new Error("Token acquisition returned no access token");
  return result.accessToken;
}

/** Reads the `roles` claim of an access token we just received from the token endpoint. */
export function rolesFromAccessToken(token: string): string[] {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
      roles?: unknown;
    };
    return Array.isArray(payload.roles)
      ? payload.roles.filter((r): r is string => typeof r === "string")
      : [];
  } catch {
    return [];
  }
}
