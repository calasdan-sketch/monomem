// Writer names an import claimed (never proof): added to a note that is already here, and kept with a held write until a person
// decides it. Free functions over the Store, like the other src/store modules.
import type { Store } from "../store.js";
import { cleanWriter } from "../actor.js";
import { MAX_TAINT_NAMES, mergedToStorage, parseMerged } from "../trust.js";

export interface HeldClaims {
  writer?: string;
  creator?: string;
  names?: string[];
}

const heldKey = (id: number): string => `held_claims:${id}`;

/** Keep what a held write's import claimed. In the hold's own transaction; the hold table itself has no column for it. */
export function saveHeldClaims(s: Store, id: number, c: HeldClaims | undefined): void {
  const names = [...new Set((c?.names ?? []).map((n) => cleanWriter(n)).filter(Boolean))].slice(0, MAX_TAINT_NAMES);
  const kept = { ...(c?.writer ? { writer: cleanWriter(c.writer) } : {}), ...(c?.creator ? { creator: cleanWriter(c.creator) } : {}), ...(names.length ? { names } : {}) };
  if (Object.keys(kept).length) s.setMeta(heldKey(id), JSON.stringify(kept));
}

export function heldClaims(s: Store, id: number): HeldClaims {
  try {
    const v = JSON.parse(s.getMeta(heldKey(id)) ?? "{}") as { writer?: unknown; creator?: unknown; names?: unknown };
    return {
      ...(typeof v.writer === "string" ? { writer: v.writer } : {}),
      ...(typeof v.creator === "string" ? { creator: v.creator } : {}),
      ...(Array.isArray(v.names) ? { names: v.names.filter((n): n is string => typeof n === "string") } : {}),
    };
  } catch {
    return {}; // damaged: the write is still decided by a person; only the claimed names are missing
  }
}

export function dropHeldClaims(s: Store, id: number): void {
  s.db.prepare("DELETE FROM _meta WHERE key = ?").run(heldKey(id));
}

/**
 * Add claimed names to a note that is already here (its text did not change): the writer set grows, and the claimed writer is
 * filled in only where the note has none. Returns whether anything is (or, with `dry`, would be) new.
 */
export function addWriterClaims(s: Store, id: number, claim: { writer?: string; creator?: string; names: readonly string[] }, dry = false): boolean {
  return s.transaction(() => {
    const row = s.db.prepare("SELECT written_by, imported_written_by, imported_created_by, merged_from_writers FROM notes WHERE id = ?").get(id) as
      | { written_by: string; imported_written_by: string; imported_created_by: string; merged_from_writers: string }
      | undefined;
    if (!row) return false;
    const have = parseMerged(row.merged_from_writers);
    const fresh = [...new Set(claim.names.map((n) => cleanWriter(n)).filter((n) => n && n !== row.written_by && !have.includes(n)))].slice(0, Math.max(0, MAX_TAINT_NAMES - have.length));
    const writer = row.imported_written_by || cleanWriter(claim.writer);
    const creator = row.imported_created_by || cleanWriter(claim.creator);
    if (!fresh.length && writer === row.imported_written_by && creator === row.imported_created_by) return false;
    if (!dry) s.db.prepare("UPDATE notes SET merged_from_writers = ?, imported_written_by = ?, imported_created_by = ? WHERE id = ?").run(mergedToStorage([...have, ...fresh]), writer, creator, id);
    return true;
  });
}

/** Ids of the notes with exactly this title, live ones first (an import looks among them for a note it already brought in). */
export function noteIdsByTitle(s: Store, title: string, namespace: string | null): number[] {
  const rows = s.db.prepare("SELECT id FROM notes WHERE title = ? AND (? IS NULL OR namespace = ?) ORDER BY archived_at IS NOT NULL, id").all(title, namespace, namespace) as Array<{ id: number }>;
  return rows.map((r) => Number(r.id));
}
