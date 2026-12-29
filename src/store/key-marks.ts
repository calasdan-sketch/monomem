// Marks beside the database that say what the store's encryption is, readable without opening the database: the sealed
// marker (state.db.sealed) and the keys an interrupted `encrypt disable` moved aside. The hook reads them when the store
// cannot be opened and no key file is there: a sign of encryption means an event is never spooled unsealed, and no sign
// means a plain store keeps its events as before. Free functions; Store keeps one-line calls. Never throws.

import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** The marker beside the database at `dbPath` that says it holds sealed notes. It holds no key and no note text. */
export const sealedMarkerPath = (dbPath: string): string => `${dbPath}.sealed`;

const MARKER_TEXT =
  "Monomem: this database holds sealed (encrypted) notes. This file says so without opening the database, so a captured event is never kept unsealed when the key file is missing. It holds no key and no note text.\n";

/**
 * Write the marker: `encrypt enable`, a store that opens with a key and sealed notes, and sealed notes seen with no key file
 * (Store.writeKey's refusal, the hook's drop), so a database copied or restored without its key gets one too. Best effort.
 */
export function markSealed(dbPath: string): void {
  if (dbPath === ":memory:") return;
  try {
    if (!existsSync(sealedMarkerPath(dbPath))) writeFileSync(sealedMarkerPath(dbPath), MARKER_TEXT, { mode: 0o600 });
  } catch {
    /* a read-only folder: the hook then reads the other signs, or the database itself */
  }
}

/** Remove the marker (`encrypt disable` committed, or a store that opens with no key file and no sealed notes). Best effort. */
export function unmarkSealed(dbPath: string): void {
  if (dbPath === ":memory:") return;
  try {
    rmSync(sealedMarkerPath(dbPath), { force: true });
  } catch {
    /* best effort: the next open with no key and no sealed notes tries again */
  }
}

/**
 * At open: with a key and sealed notes the marker is there (so a store sealed before 1.14.0 gets one on its first open);
 * with no key file and no sealed notes it is not. `sealed` is asked only when the marker would change.
 */
export function sealedMarkerAtOpen(dbPath: string, hasKey: boolean, sealed: () => boolean): void {
  if (dbPath === ":memory:") return;
  try {
    const there = existsSync(sealedMarkerPath(dbPath));
    if (hasKey && !there && sealed()) markSealed(dbPath);
    else if (!hasKey && there && !sealed()) unmarkSealed(dbPath);
  } catch {
    /* best effort */
  }
}

/** `.key.disabling-<pid>` files beside the key file `kp`: [path, pid] (crash leftovers of `encrypt disable`). */
export function asideKeyFiles(kp: string): Array<{ path: string; pid: number }> {
  const prefix = `${basename(kp)}.disabling-`;
  const out: Array<{ path: string; pid: number }> = [];
  try {
    for (const f of readdirSync(dirname(kp))) {
      if (!f.startsWith(prefix)) continue;
      const pid = Number(f.slice(prefix.length));
      if (Number.isInteger(pid) && pid > 0) out.push({ path: join(dirname(kp), f), pid });
    }
  } catch {
    /* directory unreadable: nothing to recover */
  }
  return out;
}
