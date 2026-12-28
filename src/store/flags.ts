// "This looks wrong" flags (R2-02, 1.5.0). An agent flags a note instead of overwriting it; the note itself never changes. A
// flag names the version (rev) it was about and counts only while the note is still at that version and nobody kept it.
// Flags by the note's own writer are refused, and flags by a writer on the distrust list are ignored when read (the list can
// change after the flag). A flag by any other writer takes a note no person confirmed out of session start; a note a person
// confirmed stays there, labelled (a poisoned agent must not be able to erase confirmed memory). The reason is agent text:
// shown on reads (through the untrusted wrapper), never at session start, sealed at rest when encryption is on (`encrypt
// enable` / `disable` seal and open the ones already there). note_flags has no sealed column: a reason is sealed when it has
// the exact shape of sealed text, and a new reason that starts like it is refused.
// Free functions over the Store; Store keeps a one-line delegate for each. Imports `type { Store }` only.

import type { NoteRecord, NoteRow, Store } from "../store.js";
import { currentWriter } from "../actor.js";
import { ValidationError } from "../errors.js";
import { printable } from "../security.js";
import { matchesDistrust } from "../trust.js";
import { ENC_PREFIX_V3, decryptV3, encryptV3, isV3Envelope } from "../crypto.js";
import type { Unopened } from "./side-seal.js";

export const MAX_FLAG_REASON = 200;
export const MAX_FLAGS_PER_DAY = 20;
const DAY_MS = 86_400_000;

/** One flag as a reader sees it. */
export interface NoteFlag { by: string; reason: string; at: string }
/** One row of the flagged list (`monomem review`). */
export interface FlaggedItem { id: number; namespace: string; title: string; writer: string; flags: NoteFlag[] }

const flagAad = (noteId: number, flagId: number): string => `flag|${noteId}|${flagId}`;

/** note_flags only ever gains rows: once it has one it always will. An empty answer is re-asked at most once a second. */
const seen = new WeakMap<Store, { any: boolean; at: number }>();
function anyFlags(s: Store): boolean {
  const c = seen.get(s);
  if (c && (c.any || Date.now() - c.at < 1000)) return c.any;
  const any = s.db.prepare("SELECT 1 FROM note_flags LIMIT 1").get() !== undefined;
  seen.set(s, { any, at: Date.now() });
  return any;
}

export function flagNote(s: Store, id: number, reason: unknown): { note_id: number; rev: number; at: string } | null {
  // Visibility first: a reason error on a hidden note would tell it apart from a missing id (final-security SF1).
  const n = s.readVisible(id, { hideArchived: true });
  if (!n) return null;
  const why = typeof reason === "string" ? reason.replace(/\s+/g, " ").trim() : "";
  if (!why) throw new ValidationError("reason is required: say in one line what looks wrong");
  if (why.length > MAX_FLAG_REASON) throw new ValidationError(`reason is at most ${MAX_FLAG_REASON} characters`);
  // A plain reason is told from a sealed one by its look (store/side-seal.ts): one that starts like sealed text is refused.
  if (why.startsWith(ENC_PREFIX_V3)) throw new ValidationError(`reason cannot start with "${ENC_PREFIX_V3}" (sealed text starts that way): write it another way`);
  const w = currentWriter();
  if (w !== "" && n.written_by === w) throw new ValidationError("this is your own note: change it (memory_save with its id) instead of flagging it");
  const at = new Date().toISOString();
  const today = Number((s.db.prepare("SELECT COUNT(*) AS c FROM note_flags WHERE flagged_by = ? AND at >= ?").get(w, new Date(Date.now() - DAY_MS).toISOString()) as { c: number }).c);
  if (today >= MAX_FLAGS_PER_DAY) throw new ValidationError(`at most ${MAX_FLAGS_PER_DAY} flags per writer per day; ask the user instead`);
  // SF-4: a flag is a write, so it counts toward the flood guard. The gate runs BEFORE the transaction: when it pauses the
  // writer it throws, and inside the transaction that throw rolled the pause back too (the writer was never paused).
  s.floodGate("full");
  return s.transaction(() => {
    const fid = Number(s.db.prepare("INSERT INTO note_flags (note_id, note_rev, flagged_by, reason, at) VALUES (?, ?, ?, '', ?)").run(n.id, n.rev, w, at).lastInsertRowid);
    const key = s.writeKey();
    s.db.prepare("UPDATE note_flags SET reason = ? WHERE id = ?").run(key ? encryptV3(why, key, flagAad(n.id, fid)) : printable(why, MAX_FLAG_REASON), fid);
    seen.set(s, { any: true, at: Date.now() });
    s.audit({ op: "flag", id: n.id, namespace: n.namespace });
    return { note_id: n.id, rev: n.rev, at };
  });
}

/** The flags that count for this version of the note, oldest first: not cleared, not the writer's own, not a distrusted writer's. */
function activeFlags(s: Store, row: Pick<NoteRow, "id" | "rev" | "namespace" | "written_by">): NoteFlag[] {
  if (!anyFlags(s)) return [];
  const rows = s.db
    .prepare("SELECT id, flagged_by, reason, at FROM note_flags WHERE note_id = ? AND note_rev = ? AND cleared_at IS NULL ORDER BY id")
    .all(row.id, row.rev) as Array<{ id: number; flagged_by: string; reason: string; at: string }>;
  if (!rows.length) return [];
  const rules = s.distrustRules();
  const sid = rules.length ? s.serverId() : "";
  return rows
    .filter((f) => f.flagged_by !== row.written_by && !(rules.length && matchesDistrust(rules, { namespace: row.namespace, written_by: f.flagged_by }, sid)))
    .map((f) => ({ by: f.flagged_by, reason: openReason(s, f.reason, Number(row.id), Number(f.id)), at: f.at }));
}

/** A reason as shown. note_flags has no sealed column, so a reason is sealed when it has the exact shape of sealed text. */
function openReason(s: Store, v: string, noteId: number, flagId: number): string {
  if (!isV3Envelope(v)) return v;
  const key = s.readKey();
  if (!key) return "[reason sealed: the key is missing]";
  try {
    return decryptV3(v, key, flagAad(noteId, flagId));
  } catch {
    return "[reason sealed: it does not open with this key]";
  }
}

/**
 * `encrypt enable` (on) and `disable` (off), inside their write transaction (store/side-seal.ts): every flag reason is
 * sealed with the key, or opened. A reason with the shape of sealed text that does not open is added to `unopened`.
 */
export function sealFlagReasons(s: Store, key: Buffer, on: boolean, unopened: Unopened[]): void {
  const rows = s.db.prepare("SELECT id, note_id, reason FROM note_flags WHERE reason <> ''").all() as Array<{ id: number; note_id: number; reason: string }>;
  const upd = s.db.prepare("UPDATE note_flags SET reason = ? WHERE id = ?");
  for (const r of rows) {
    const [id, aad] = [Number(r.id), flagAad(Number(r.note_id), Number(r.id))];
    const sealed = isV3Envelope(r.reason);
    if (on && !sealed) upd.run(encryptV3(r.reason, key, aad), id);
    if (!on && sealed) {
      try {
        upd.run(decryptV3(r.reason, key, aad), id);
      } catch {
        unopened.push({ what: "flag reason", drop: (lost) => upd.run(lost, id) });
      }
    }
  }
}

/** `encrypt status --surfaces`: [sealed, plain] flag reasons. */
export function flagReasonCounts(s: Store): [number, number] {
  const rows = s.db.prepare("SELECT reason FROM note_flags WHERE reason <> ''").all() as Array<{ reason: string }>;
  const sealed = rows.filter((r) => isV3Envelope(r.reason)).length;
  return [sealed, rows.length - sealed];
}

/** rec(): `flagged` and `flagged_label` on a note with active flags; other notes keep their exact shape. */
export function annotateFlags(s: Store, row: NoteRow, out: NoteRecord): NoteRecord {
  if (row.rev === undefined || row.archived_at) return out;
  const flags = activeFlags(s, row);
  if (!flags.length) return out;
  const names = [...new Set(flags.map((f) => printable(f.by, 60)))];
  out.flagged = flags;
  out.flagged_label = `[flagged by ${names.slice(0, 3).join(", ")}${names.length > 3 ? `, +${names.length - 3}` : ""}]`;
  return out;
}

/** Live notes with active flags, for `monomem review` (newest flag first). */
export function flaggedList(s: Store, namespaces?: string[]): FlaggedItem[] {
  if (!anyFlags(s)) return [];
  const ids = (s.db
    .prepare(
      `SELECT n.id FROM notes n JOIN note_flags f ON f.note_id = n.id AND f.note_rev = n.rev AND f.cleared_at IS NULL
        WHERE n.archived_at IS NULL${namespaces ? ` AND n.namespace IN (${namespaces.map(() => "?").join(",")})` : ""}
        GROUP BY n.id ORDER BY max(f.id) DESC LIMIT 200`
    )
    .all(...(namespaces ?? [])) as Array<{ id: number }>).map((r) => Number(r.id));
  const out: FlaggedItem[] = [];
  for (const id of ids) {
    const n = s.readVisible(id, { hideArchived: true });
    if (n?.flagged) out.push({ id: n.id, namespace: n.namespace, title: n.title, writer: n.written_by, flags: n.flagged });
  }
  return out;
}

/** A person keeps the note as it is: the flags on its current version are cleared (they stay on record). Returns how many. */
export function keepFlagged(s: Store, id: number): number {
  const n = s.read(id); // gate-ok: operator action from the CLI; clears flags, returns a count only
  if (!n) return 0;
  const by = currentWriter() || "cli";
  const c = s.transaction(() => Number(s.db.prepare("UPDATE note_flags SET cleared_at = ?, cleared_by = ? WHERE note_id = ? AND note_rev = ? AND cleared_at IS NULL").run(new Date().toISOString(), by, id, n.rev).changes));
  if (c) s.audit({ op: "flag-keep", id, namespace: n.namespace });
  return c;
}

/** `monomem check --rescan` (src/rescan.ts): the current version of the note already has an open flag (anyone's). */
export function hasOpenFlag(s: Store, id: number, rev: number): boolean {
  if (!anyFlags(s)) return false;
  return s.db.prepare("SELECT 1 FROM note_flags WHERE note_id = ? AND note_rev = ? AND cleared_at IS NULL LIMIT 1").get(id, rev) !== undefined;
}

/**
 * `monomem check --rescan`: hold a stored note that today's linter matches. An ordinary flag by `by` (not counted toward the
 * per-writer daily limit or the flood guard: it is the owner's own command, and the reason is a linter label, never note text).
 */
export function holdByRescan(s: Store, n: { id: number; rev: number; namespace: string }, by: string, reason: string): void {
  s.transaction(() => {
    const fid = Number(s.db.prepare("INSERT INTO note_flags (note_id, note_rev, flagged_by, reason, at) VALUES (?, ?, ?, '', ?)").run(n.id, n.rev, by, new Date().toISOString()).lastInsertRowid);
    const key = s.writeKey(); // sealed like every other flag reason, so `encrypt status --surfaces` can say "yes"
    s.db.prepare("UPDATE note_flags SET reason = ? WHERE id = ?").run(key ? encryptV3(printable(reason, MAX_FLAG_REASON), key, flagAad(n.id, fid)) : printable(reason, MAX_FLAG_REASON), fid);
    seen.set(s, { any: true, at: Date.now() });
    s.audit({ op: "rescan-hold", id: n.id, namespace: n.namespace });
  });
}
