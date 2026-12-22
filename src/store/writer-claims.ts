// Writer names an import claimed (never proof): added to a note that is already here, and kept with a held write until a person
// decides it. Free functions over the Store, like the other src/store modules.
import type { Store } from "../store.js";
import { cleanWriter } from "../actor.js";
import { MAX_TAINT_NAMES, capTaint, matchesDistrust, mergedToStorage, parseMerged } from "../trust.js";
import { deleteMeta } from "./chat-feed.js";

export interface HeldClaims {
  writer?: string;
  creator?: string;
  names?: string[];
  /** A folder import wants to know which note this write becomes (takeHeldNote). */
  track?: boolean;
}

const heldKey = (id: number): string => `held_claims:${id}`;
const becameKey = (id: number): string => `held_note:${id}`;
const clean = (names: readonly (string | undefined)[]): string[] => [...new Set(names.map((n) => cleanWriter(n)).filter(Boolean))];

/**
 * A claim within MAX_TAINT_NAMES. Never dropped: the first `keep` names, the writer, the creator, and every name a distrust rule
 * matches in `namespace`. `cut`: names were left out.
 */
export function capClaim<T extends { writer?: string; creator?: string; names: string[] }>(s: Store, namespace: string, claim: T, keep: readonly string[] = []): T & { cut: boolean } {
  const all = clean(claim.names);
  const names = all.length > MAX_TAINT_NAMES ? capTaint(all, new Set(clean([...keep, claim.writer, claim.creator])), s.distrustRules(), namespace, s.serverId()) : all;
  return { ...claim, names, cut: names.length < all.length };
}

/** Keep what a held write's import claimed. In the hold's own transaction; the hold table itself has no column for it. */
export function saveHeldClaims(s: Store, id: number, c: HeldClaims | undefined): void {
  // The shown writer and creator are always among the names, so a distrust rule on them matches the approved note.
  const names = c?.names || c?.writer ? clean([c.writer, c.creator, ...(c.names ?? [])]).slice(0, MAX_TAINT_NAMES + 2) : [];
  const kept = { ...(c?.writer ? { writer: cleanWriter(c.writer) } : {}), ...(c?.creator ? { creator: cleanWriter(c.creator) } : {}), ...(names.length ? { names } : {}), ...(c?.track ? { track: true } : {}) };
  if (Object.keys(kept).length) s.setMeta(heldKey(id), JSON.stringify(kept));
}

/** A later import of the same text knows more (or something else) about its writer: the names add up, the newest writer is shown. */
export function mergeHeldClaims(s: Store, id: number, c: HeldClaims): void {
  s.transaction(() => {
    if (!s.db.prepare("SELECT 1 FROM quarantine WHERE id = ?").get(id)) return; // decided meanwhile
    const old = heldClaims(s, id);
    saveHeldClaims(s, id, { writer: c.writer ?? old.writer, creator: c.creator ?? old.creator, names: [...(c.names ?? []), ...(old.writer ? [old.writer] : []), ...(old.names ?? [])], track: c.track || old.track });
  });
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
  deleteMeta(s, heldKey(id));
}

/**
 * What became of a held write that is no longer in the queue: the note it became, "rejected", or "unknown" when a Monomem from
 * before the claims were kept decided it (that one leaves them behind). Call forgetHeld once the answer is stored elsewhere.
 */
export function heldOutcome(s: Store, id: number): number | "rejected" | "unknown" {
  const v = Number(s.getMeta(becameKey(id)) ?? 0);
  return v || (s.getMeta(heldKey(id)) === null || s.getMeta(heldKey(id)) === undefined ? "rejected" : "unknown");
}
export function forgetHeld(s: Store, id: number): void {
  deleteMeta(s, becameKey(id));
  deleteMeta(s, heldKey(id));
}

/** Whose held write is this: a new note from the file with this source, a change of some note, or something else (an app's save, a synced note)? */
export function holdIsFrom(s: Store, id: number, source: string): "this file" | "an edit" | "other" {
  const q = s.db.prepare("SELECT op, source, imported_unverified AS u, sync_origin AS o FROM quarantine WHERE id = ?").get(id) as { op: string; source: string | null; u: number; o: string | null } | undefined;
  if (q?.op === "update") return "an edit";
  return q && Number(q.u) === 1 && q.o === null && q.source === source ? "this file" : "other";
}

/**
 * Add claimed names to a note that is already here (its text did not change): the writer set grows, and the claimed writer is
 * filled in only where the note has none, or, with `correct`, replaced (the earlier name stays in the set). Returns whether
 * anything is (or, with `dry`, would be) new. A name in the set is never dropped to make room for a new one.
 */
export function addWriterClaims(s: Store, id: number, claim: { writer?: string; creator?: string; names: readonly string[] }, opts: { dry?: boolean; correct?: boolean } = {}): boolean {
  const plan = (): { names: string[]; writer: string; creator: string; namespace: string } | null => {
    const row = s.db.prepare("SELECT namespace, written_by, imported_written_by, imported_created_by, merged_from_writers FROM notes WHERE id = ?").get(id) as
      | { namespace: string; written_by: string; imported_written_by: string; imported_created_by: string; merged_from_writers: string }
      | undefined;
    if (!row) return null;
    const have = parseMerged(row.merged_from_writers);
    const pick = (old: string, said: string | undefined): string => (opts.correct && cleanWriter(said)) || old || cleanWriter(said);
    const writer = pick(row.imported_written_by, claim.writer);
    const creator = pick(row.imported_created_by, claim.creator);
    const keep = [...new Set([...have, ...(row.imported_written_by && writer !== row.imported_written_by ? [row.imported_written_by] : [])])];
    const fresh = clean(claim.names).filter((n) => n !== row.written_by && !keep.includes(n));
    let room = MAX_TAINT_NAMES - keep.length;
    const rules = fresh.length > room ? s.distrustRules() : [];
    const ruled = (n: string): boolean => matchesDistrust(rules, { namespace: row.namespace, written_by: "", merged_from_writers: [n] }, s.serverId());
    const names = [...keep, ...fresh.filter((n) => ruled(n) || n === writer || room-- > 0)];
    return names.length === have.length && writer === row.imported_written_by && creator === row.imported_created_by ? null : { names, writer, creator, namespace: row.namespace };
  };
  // Looked at first without the write lock: most files of a folder have nothing new.
  if (!plan()) return false;
  if (opts.dry) return true;
  return s.transaction(() => {
    const p = plan();
    if (!p) return false;
    s.db.prepare("UPDATE notes SET merged_from_writers = ?, imported_written_by = ?, imported_created_by = ? WHERE id = ?").run(mergedToStorage(p.names), p.writer, p.creator, id);
    s.audit({ op: "writer-claims", id, namespace: p.namespace });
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
