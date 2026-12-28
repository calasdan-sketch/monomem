// References from the import file (Unreleased). A file brought in from another system can carry that system's own ids for
// what it records: a dispatcher's receipt, attempt_id, task_id, run_id, trace_id, request_id or revision. The other side
// keeps them in its ledger, so they trace the note back there even when the file names no writer. Monomem keeps them on the
// note as an UNVERIFIED claim, "references from the file", and shows them wherever it shows where a note came from
// (memory_read, `why`, `blame`, the provenance lines), inside the untrusted framing: "the import file said ... (not checked
// by Monomem)". They are never used for trust, matching or search.
//
// Only the names in FILE_REF_KEYS; each value a string or an integer of at most MAX_FILE_REF_CHARS printable characters; at
// most MAX_FILE_REFS. A value that looks like a secret (the same check as a rejection reason: a "receipt" or a "request_id"
// can be a real token) is left out, and the import report says so. A file with references replaces the note's set; a file
// with none leaves it (an export that could not open them must not wipe them on the way back).
//
// Storage: its own side table `note_file_refs` (+ a delete trigger), made by the first import that has any. No schema
// bump. Sealed at rest when encryption is on (`encrypt enable` / `disable` seal and open them: store/side-seal.ts). Export
// carries them (Markdown header lines, JSON `file_refs`), and import reads them back. Imports `type { Store }` only.

import type { NoteRecord, NoteRow, Store } from "../store.js";
import { decryptV3, encryptV3, isV3Envelope } from "../crypto.js";
import { secretIn } from "./rejections.js";
import type { Unopened } from "./side-seal.js";

export const FILE_REF_KEYS = ["receipt", "attempt_id", "task_id", "run_id", "trace_id", "request_id", "revision"] as const;
export type FileRefKey = (typeof FILE_REF_KEYS)[number];
export type FileRefs = Partial<Record<FileRefKey, string | number>>;
export const MAX_FILE_REFS = 8;
export const MAX_FILE_REF_CHARS = 100;

const SCHEMA = `CREATE TABLE IF NOT EXISTS note_file_refs (
  note_id INTEGER PRIMARY KEY,
  refs TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS note_file_refs_ad AFTER DELETE ON notes BEGIN DELETE FROM note_file_refs WHERE note_id = old.id; END;`;
const aad = (noteId: number): string => `file-refs|${noteId}`;
/** Control, invisible and direction-changing characters: a value with one is not taken. */
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;
const hasTable = (s: Store): boolean => s.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'note_file_refs'").get() !== undefined;

/** note_file_refs only ever gains rows in practice: an empty answer is re-asked at most once a second. */
const seen = new WeakMap<Store, { any: boolean; at: number }>();
function anyRefs(s: Store): boolean {
  const c = seen.get(s);
  if (c && (c.any || Date.now() - c.at < 1000)) return c.any;
  const any = hasTable(s) && s.db.prepare("SELECT 1 FROM note_file_refs LIMIT 1").get() !== undefined;
  seen.set(s, { any, at: Date.now() });
  return any;
}

/** A value one of these names takes: a string (trimmed) or an integer, of 1 to 100 printable characters. null otherwise. */
export function refValue(v: unknown): string | number | null {
  if (typeof v === "number") return Number.isSafeInteger(v) && String(v).length <= MAX_FILE_REF_CHARS ? v : null;
  if (typeof v !== "string") return null;
  const t = v.trim();
  return t && Array.from(t).length <= MAX_FILE_REF_CHARS && !UNPRINTABLE.test(t) ? t : null;
}

/** Is this a header field the references take? (sync/writers.ts: then it is not kept as text under the note as well.) */
export const isRefField = (key: string, v: unknown): boolean => (FILE_REF_KEYS as readonly string[]).includes(key) && refValue(v) !== null;

/**
 * What a file's header (or an export's `file_refs`) says: the references kept, and the names left out because they look
 * like a secret. `check: false` (reading back what was already checked) skips the secret check.
 */
export function fileRefsFrom(src: unknown, check = true): { refs: FileRefs; secrets: FileRefKey[] } {
  const refs: FileRefs = {};
  const secrets: FileRefKey[] = [];
  if (!src || typeof src !== "object" || Array.isArray(src)) return { refs, secrets };
  const o = src as Record<string, unknown>;
  for (const k of FILE_REF_KEYS) {
    const v = refValue(o[k]);
    if (v === null || Object.keys(refs).length >= MAX_FILE_REFS) continue;
    if (check && secretIn(String(v))) secrets.push(k);
    else refs[k] = v;
  }
  return { refs, secrets };
}

/** The references kept for a note: opened, "sealed" when they do not open here, undefined when there are none. */
export function fileRefsOf(s: Store, noteId: number): FileRefs | "sealed" | undefined {
  if (!anyRefs(s)) return undefined;
  const r = s.db.prepare("SELECT refs FROM note_file_refs WHERE note_id = ?").get(noteId) as { refs: string } | undefined;
  if (!r) return undefined;
  try {
    const json = isV3Envelope(r.refs) ? decryptV3(r.refs, s.readKey(), aad(noteId)) : r.refs;
    return fileRefsFrom(JSON.parse(json), false).refs;
  } catch {
    return "sealed";
  }
}

/**
 * An import's write: the file's references become the note's (sealed with a key). A file with none leaves the note's as
 * they are. Writes only when they differ, so running an import again changes nothing.
 */
export function keepFileRefs(s: Store, noteId: number, refs: FileRefs): void {
  const json = JSON.stringify(refs);
  if (json === "{}") return;
  const now = fileRefsOf(s, noteId);
  if (now !== "sealed" && JSON.stringify(now ?? {}) === json) return;
  s.writeTx(() => {
    if (!s.db.prepare("SELECT 1 FROM notes WHERE id = ?").get(noteId)) return; // deleted meanwhile
    s.db.exec(SCHEMA);
    const key = s.writeKey();
    s.db.prepare("INSERT OR REPLACE INTO note_file_refs (note_id, refs, at) VALUES (?, ?, ?)").run(noteId, key ? encryptV3(json, key, aad(noteId)) : json, new Date().toISOString());
  });
  seen.set(s, { any: true, at: Date.now() });
}

/** `the import file said receipt "rcpt-9f31", revision 2 (not checked by Monomem)`: every value JSON-quoted (a number bare). */
export function fileRefsLabel(refs: FileRefs | "sealed"): string {
  if (refs === "sealed") return "the import file said something about this note that is sealed and does not open here (not checked by Monomem)";
  const parts = FILE_REF_KEYS.filter((k) => refs[k] !== undefined).map((k) => `${k} ${typeof refs[k] === "number" ? refs[k] : JSON.stringify(refs[k])}`);
  return `the import file said ${parts.join(", ")} (not checked by Monomem)`;
}

/** rec(): `file_refs` and `file_refs_label` on a note an import gave references; other notes keep their exact shape. */
export function annotateFileRefs(s: Store, row: NoteRow, out: NoteRecord): NoteRecord {
  const refs = fileRefsOf(s, Number(row.id));
  if (refs === undefined) return out;
  if (refs !== "sealed") out.file_refs = refs;
  out.file_refs_label = fileRefsLabel(refs);
  return out;
}

/**
 * `encrypt enable` (on) and `disable` (off), inside their write transaction (store/side-seal.ts): every set of references
 * is sealed with the key, or opened. One that does not open is added to `unopened` (dropping it deletes it).
 */
export function sealFileRefs(s: Store, key: Buffer, on: boolean, unopened: Unopened[]): void {
  if (!hasTable(s)) return;
  const rows = s.db.prepare("SELECT note_id, refs FROM note_file_refs").all() as Array<{ note_id: number; refs: string }>;
  const upd = s.db.prepare("UPDATE note_file_refs SET refs = ? WHERE note_id = ?");
  for (const r of rows) {
    const id = Number(r.note_id);
    const sealed = isV3Envelope(r.refs);
    if (on && !sealed) upd.run(encryptV3(r.refs, key, aad(id)), id);
    if (!on && sealed) {
      try {
        upd.run(decryptV3(r.refs, key, aad(id)), id);
      } catch {
        unopened.push({ what: "file reference list", drop: () => s.db.prepare("DELETE FROM note_file_refs WHERE note_id = ?").run(id) });
      }
    }
  }
}

/** `encrypt status --surfaces`: [sealed, plain] reference lists (null when the table does not exist yet). */
export function fileRefCounts(s: Store): [number, number] | null {
  if (!hasTable(s)) return null;
  const rows = s.db.prepare("SELECT refs FROM note_file_refs").all() as Array<{ refs: string }>;
  const sealed = rows.filter((r) => isV3Envelope(r.refs)).length;
  return [sealed, rows.length - sealed];
}

/** One line for an import report: the values left out because they looked like secrets. "" when none. */
export function refsLeftOutLine(left: ReadonlyArray<{ file: string; names: readonly string[] }>, printable: (v: unknown, max: number) => string): string {
  const n = left.reduce((a, x) => a + x.names.length, 0);
  if (!n) return "";
  const shown = left.slice(0, 3).map((x) => `${x.names.join(", ")} in ${printable(x.file, 120)}`).join("; ");
  return `${n} reference id${n === 1 ? "" : "s"} from file headers (receipt, request_id and the like) looked like ${n === 1 ? "a secret and was" : "secrets and were"} left out: ${shown}${left.length > 3 ? `; and ${left.length - 3} more file(s)` : ""}.`;
}
