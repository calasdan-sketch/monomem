// Writer names an import claimed (never proof): added to a note that is already here, and kept with a held write until a person
// decides it. Free functions over the Store, like the other src/store modules.
import type { Store } from "../store.js";
import { cleanWriter } from "../actor.js";
import { MAX_TAINT_NAMES, capTaint, mergedToStorage, parseMerged } from "../trust.js";

export interface HeldClaims {
  writer?: string;
  creator?: string;
  names?: string[];
  /** A folder import wants to know which note this write becomes (heldNote). */
  track?: boolean;
}

const heldKey = (id: number): string => `held_claims:${id}`;
const becameKey = (id: number): string => `held_note:${id}`;

/** Keep what a held write's import claimed. In the hold's own transaction; the hold table itself has no column for it. */
export function saveHeldClaims(s: Store, id: number, c: HeldClaims | undefined): void {
  const names = [...new Set((c?.names ?? []).map((n) => cleanWriter(n)).filter(Boolean))].slice(0, MAX_TAINT_NAMES);
  const kept = { ...(c?.writer ? { writer: cleanWriter(c.writer) } : {}), ...(c?.creator ? { creator: cleanWriter(c.creator) } : {}), ...(names.length ? { names } : {}), ...(c?.track ? { track: true } : {}) };
  if (Object.keys(kept).length) s.setMeta(heldKey(id), JSON.stringify(kept));
}

export function heldClaims(s: Store, id: number): HeldClaims {
  try {
    const v = JSON.parse(s.getMeta(heldKey(id)) ?? "{}") as { writer?: unknown; creator?: unknown; names?: unknown; track?: unknown };
    return {
      ...(v.track === true ? { track: true } : {}),
      ...(typeof v.writer === "string" ? { writer: v.writer } : {}),
      ...(typeof v.creator === "string" ? { creator: v.creator } : {}),
      ...(Array.isArray(v.names) ? { names: v.names.filter((n): n is string => typeof n === "string") } : {}),
    };
  } catch {
    return {}; // damaged: the write is still decided by a person; only the claimed names are missing
  }
}

/** The held write was decided: forget its claims. `noteId`: the note it became, remembered when a folder import asked for it. */
export function dropHeldClaims(s: Store, id: number, noteId?: number): void {
  if (noteId !== undefined && heldClaims(s, id).track) s.setMeta(becameKey(id), String(noteId));
  s.db.prepare("DELETE FROM _meta WHERE key = ?").run(heldKey(id));
}

/** The note an approved held write became, once: the caller remembers it from here on. Null: not approved. */
export function takeHeldNote(s: Store, id: number, dry: boolean): number | null {
  const v = Number(s.getMeta(becameKey(id)) ?? 0);
  if (v && !dry) s.db.prepare("DELETE FROM _meta WHERE key = ?").run(becameKey(id));
  return v || null;
}

/**
 * Add claimed names to a note that is already here (its text did not change): the writer set grows, and the claimed writer is
 * filled in only where the note has none, or, with `correct`, replaced (the earlier name stays in the set). Returns whether anything is (or, with `dry`, would be) new.
 */
export function addWriterClaims(s: Store, id: number, claim: { writer?: string; creator?: string; names: readonly string[] }, opts: { dry?: boolean; correct?: boolean } = {}): boolean {
  return s.transaction(() => {
    const row = s.db.prepare("SELECT namespace, written_by, imported_written_by, imported_created_by, merged_from_writers FROM notes WHERE id = ?").get(id) as
      | { namespace: string; written_by: string; imported_written_by: string; imported_created_by: string; merged_from_writers: string }
      | undefined;
    if (!row) return false;
    const have = parseMerged(row.merged_from_writers);
    const fresh = [...new Set(claim.names.map((n) => cleanWriter(n)).filter((n) => n && n !== row.written_by && !have.includes(n)))];
    const pick = (old: string, said: string | undefined): string => (opts.correct && cleanWriter(said)) || old || cleanWriter(said);
    const writer = pick(row.imported_written_by, claim.writer);
    const creator = pick(row.imported_created_by, claim.creator);
    const old = row.imported_written_by && writer !== row.imported_written_by ? [row.imported_written_by] : [];
    const names = capTaint([...new Set([...have, ...old, ...fresh])], new Set(), s.distrustRules(), row.namespace, s.serverId());
    if (names.length === have.length && writer === row.imported_written_by && creator === row.imported_created_by) return false;
    if (opts.dry) return true;
    s.db.prepare("UPDATE notes SET merged_from_writers = ?, imported_written_by = ?, imported_created_by = ? WHERE id = ?").run(mergedToStorage(names), writer, creator, id);
    s.audit({ op: "writer-claims", id, namespace: row.namespace });
    return true;
  });
}

/** Every note's id by namespace and title, live ones first (a folder import looks here for a note with a file's text). */
export function noteIdsByTitle(s: Store): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const r of s.db.prepare("SELECT id, namespace, title FROM notes ORDER BY archived_at IS NOT NULL, id").iterate() as Iterable<{ id: number; namespace: string; title: string }>) {
    const k = titleKey(r.namespace, r.title);
    const ids = out.get(k);
    if (ids) ids.push(Number(r.id));
    else out.set(k, [Number(r.id)]);
  }
  return out;
}
export const titleKey = (namespace: string, title: string): string => `${namespace}\0${title}`;
