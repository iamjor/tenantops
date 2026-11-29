import { chownSync, existsSync, renameSync, statSync, writeFileSync } from "node:fs";
import { parseKeyRing } from "./keyring";

/**
 * Key-ring file operations for maintenance. They work on key-ring JSON and never print key bytes;
 * callers report key ids only. Key bytes are compared, never logged.
 */
type RingJson = { active: string; keys: Record<string, string> };

const toJson = (text: string): RingJson => {
  parseKeyRing(text); // validates format, key lengths and the active key
  const data = JSON.parse(text) as RingJson;
  return { active: data.active, keys: { ...data.keys } };
};

const same = (a: string, b: string) => Buffer.from(a, "base64").equals(Buffer.from(b, "base64"));

/**
 * Adds keys that exist in a backup ring but are missing from the current ring. The current active
 * key and every current key stay as they are. A key id present in both with different bytes is a
 * conflict: nothing is merged and the caller must investigate.
 */
export function mergeKeyRings(
  currentText: string,
  backupText: string,
): { text: string; added: string[]; conflicts: string[] } {
  const current = toJson(currentText);
  const backup = toJson(backupText);
  const added: string[] = [];
  const conflicts: string[] = [];
  for (const [id, key] of Object.entries(backup.keys)) {
    const mine = current.keys[id];
    if (mine === undefined) added.push(id);
    else if (!same(mine, key)) conflicts.push(id);
  }
  if (conflicts.length > 0) return { text: currentText, added: [], conflicts };
  for (const id of added) current.keys[id] = backup.keys[id]!;
  return { text: JSON.stringify(current) + "\n", added, conflicts };
}

/** Removes a key that is not the active one. */
export function retireKeyFromRing(text: string, id: string): string {
  const ring = toJson(text);
  if (ring.active === id) throw new Error(`key ${id} is the active key and cannot be retired`);
  if (!(id in ring.keys)) throw new Error(`key ${id} is not in the key ring`);
  delete ring.keys[id];
  return JSON.stringify(ring) + "\n";
}

/**
 * Replaces a key-ring file atomically with mode 0600. When run as root (a one-shot maintenance
 * container that must replace a file owned by the application user), the new file keeps the
 * previous file's owner, so the application can still read it.
 */
export function writeKeyRingFile(path: string, text: string): void {
  parseKeyRing(text);
  const previous = existsSync(path) ? statSync(path) : undefined;
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  if (previous && process.getuid?.() === 0) chownSync(tmp, previous.uid, previous.gid);
  renameSync(tmp, path);
}
