/**
 * Workspace capabilities. Every API, job, export, event stream, assistant tool and MCP tool checks
 * one of these on the server. Platform admins hold all capabilities for shared tenant data, but
 * never gain access to another user's private tasks or chats.
 */
export const CAPABILITIES = [
  "tenant.read",
  "tenant.security.read",
  "tasks.manage",
  "scans.run",
  "previews.create",
  "cleanup.approve",
  "licenses.change",
  "identity.act",
  "groups.manage",
  "devices.sync",
  "entitlements.manage",
  "connector.manage",
  "ai.use",
  "ai.settings",
  "mcp.admin",
  "audit.read",
  "exports.run",
  "automations.run",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/** Capabilities that change tenant state or expose credentials. Require MFA and recent strong reauth. */
export const PRIVILEGED: ReadonlySet<Capability> = new Set([
  "cleanup.approve",
  "licenses.change",
  "identity.act",
  "groups.manage",
  "devices.sync",
  "connector.manage",
  "ai.settings",
  "mcp.admin",
  "automations.run",
]);

/** Capabilities that may be granted to standard users. Account administration is admin-only. */
export const GRANTABLE: ReadonlySet<Capability> = new Set(CAPABILITIES);

export function isCapability(v: string): v is Capability {
  return (CAPABILITIES as readonly string[]).includes(v);
}

export function sanitizeCapabilities(values: readonly string[]): Capability[] {
  return [...new Set(values.filter(isCapability).filter((c) => GRANTABLE.has(c)))].sort();
}
