// References from the import file (1.13.0). A file brought in from another system can carry that system's own ids for
// what it records: a dispatcher's receipt, attempt_id, task_id, run_id, trace_id, request_id or revision. The other side
// keeps them in its ledger, so they trace the note back there even when the file names no writer. Monomem keeps them on the
// note as an UNVERIFIED claim, "references from the file", and shows them wherever it shows where a note came from
// (memory_read, `why`, `blame`, the provenance lines), inside the untrusted framing: "the import file said ... (not checked
// by Monomem)". They are never used for trust or matching, and word search does not see them. An exact id can be looked up
// (findByFileRef: `monomem search --ref`, `GET /search?ref=`), to go from the other system's ledger to the note.
//
// Only the names in FILE_REF_KEYS; at most MAX_FILE_REFS. A value must be an id: one word of letters, digits and
// . _ : / # @ + = ~ - (at most MAX_FILE_REF_CHARS), or a whole number. No space, quote or bracket, so a value cannot read
// as Monomem's own provenance wording ("... (signature verified)"). A value that is not an id, and one that looks like a
// secret (the same check as a rejection reason: a "receipt" or a "request_id" can be a real token), is left out, and the
// import report names it. A file with references replaces the note's set; a file
// with none leaves it (an export that could not open them must not wipe them on the way back).
//
// Storage: its own side table `note_file_refs` (+ a delete trigger), made by the first import that has any. No schema
// bump. Sealed at rest when encryption is on (`encrypt enable` / `disable` seal and open them: store/side-seal.ts). Export
// carries them (Markdown header lines, JSON `file_refs`), and import reads them back. Imports `type { Store }` only.

import type { NoteRecord, NoteRow, Store } from "../store.js";
import { decryptV3, encryptV3, isV3Envelope } from "../crypto.js";
import { NoteUnreadableError } from "../errors.js";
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
/** An id: a letter or a digit first, then letters, digits and . _ : / # @ + = ~ -; 1 to 100 in all. UUIDs, hex, ULIDs pass. */
const ID_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._:/#@+=~-]{0,99}$/;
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

/** A value one of these names takes: an id (trimmed; see ID_SHAPE) or a whole number. null otherwise. */
export function refValue(v: unknown): string | number | null {
  if (typeof v === "number") return Number.isSafeInteger(v) ? v : null;
  return typeof v === "string" && ID_SHAPE.test(v.trim()) ? v.trim() : null;
}

/** Something is written under the name (empty is nothing). */
const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);

/**
 * Is this a header field the references take? Then it is not kept as text under the note as well (sync/writers.ts): a value
 * that is not an id is left out and named in the report, not kept as text either.
 */
export const isRefField = (key: string, v: unknown): boolean => (FILE_REF_KEYS as readonly string[]).includes(key) && given(v);

/** Why a value given under one of the names was left out. */
export type RefLeftOut = "secret" | "not an id";

/**
 * What a file's header (or an export's `file_refs`) says: the references kept, and the names left out (`secrets`: looked
 * like a secret; `notIds`: not an id). `check: false` (reading back what was already checked) only drops what is not an id.
 */
export function fileRefsFrom(src: unknown, check = true): { refs: FileRefs; secrets: FileRefKey[]; notIds: FileRefKey[] } {
  const refs: FileRefs = {};
  const secrets: FileRefKey[] = [];
  const notIds: FileRefKey[] = [];
  if (!src || typeof src !== "object" || Array.isArray(src)) return { refs, secrets, notIds };
  const o = src as Record<string, unknown>;
  for (const k of FILE_REF_KEYS) {
    if (!given(o[k])) continue;
    const v = refValue(o[k]);
    if (v === null) notIds.push(k);
    else if (Object.keys(refs).length >= MAX_FILE_REFS) continue;
    else if (check && secretIn(String(v))) secrets.push(k);
    else refs[k] = v;
  }
  return { refs, secrets, notIds };
}

/** What a lookup asks for: `rcpt-9f31` (under any name) or `receipt=rcpt-9f31` (under that one). null when it is no id. */
export function parseRefQuery(raw: string): { key?: FileRefKey; value: string } | null {
  const q = raw.trim();
  const key = FILE_REF_KEYS.find((k) => q.startsWith(`${k}=`));
  const value = refValue(key ? q.slice(key.length + 1) : q);
  return value === null ? null : { ...(key ? { key } : {}), value: String(value) };
}

/** What a lookup found, and whether it could look at everything in scope. */
export interface RefHits {
  notes: NoteRecord[];
  /** Notes in scope whose references, or whose text, did not open here (no key, another key, damaged): not looked at. */
  unopened: number;
}

/**
 * The notes whose import file gave exactly this id for itself, newest first: a claim of the file, like every reference.
 * The namespaces are applied before anything is opened, so a note outside them can neither slow the lookup nor break it.
 * Every match goes through readVisible: what this caller may not see (a distrusted writer, a note above its ceiling, a
 * forgotten one) reads as not found. A replaced note is returned, with its `superseded_by`: the other ledger still points
 * at it. Ids are sealed at rest with a key, so this opens each set in scope; there is no index of them.
 */
export function findByFileRef(
  s: Store,
  q: { key?: FileRefKey; value: string },
  opts: { namespaces?: readonly string[]; includeDistrusted?: boolean; limit?: number } = {}
): RefHits {
  const out: RefHits = { notes: [], unopened: 0 };
  if (!anyRefs(s) || opts.namespaces?.length === 0) return out;
  const visible = (id: number): NoteRecord | null | "unopened" => {
    try {
      return s.readVisible(id, { hideArchived: true, ...(opts.includeDistrusted ? { includeDistrusted: true } : {}) });
    } catch (e) {
      if (e instanceof NoteUnreadableError) return "unopened"; // one damaged note must not hide the others
      throw e;
    }
  };
  const scope = opts.namespaces ? ` WHERE n.namespace IN (${opts.namespaces.map(() => "?").join(",")})` : "";
  const rows = s.db.prepare(`SELECT n.id AS id FROM note_file_refs r JOIN notes n ON n.id = r.note_id${scope} ORDER BY n.id DESC`).all(...(opts.namespaces ?? [])) as Array<{ id: number }>;
  for (const r of rows) {
    const id = Number(r.id);
    const refs = fileRefsOf(s, id);
    const match = refs !== undefined && refs !== "sealed" && FILE_REF_KEYS.some((k) => (!q.key || q.key === k) && refs[k] !== undefined && String(refs[k]) === q.value);
    if (!match && refs !== "sealed") continue;
    const n = visible(id);
    if (n === null) continue;
    if (n === "unopened" || refs === "sealed") out.unopened++;
    else out.notes.push(n);
    if (out.notes.length >= (opts.limit ?? 20)) break;
  }
  return out;
}

/** Said with a lookup's answer when `unopened` is not 0: an empty answer must not read as "no such note". */
export const REFS_UNOPENED = "some notes could not be looked at: their references or text do not open here (is the encryption key missing, or another one?)";

/** The report entries for one file: the names left out, by why. */
export function leftOutOf(file: string, r: { secrets: FileRefKey[]; notIds: FileRefKey[] }): Array<{ file: string; names: FileRefKey[]; why: RefLeftOut }> {
  return [
    ...(r.secrets.length ? [{ file, names: r.secrets, why: "secret" as const }] : []),
    ...(r.notIds.length ? [{ file, names: r.notIds, why: "not an id" as const }] : []),
  ];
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

/** What the report says for each reason. The value itself is never printed (a secret, or text made to mislead). */
export const LEFT_OUT_WHY: Record<RefLeftOut, string> = {
  secret: "it looked like a secret",
  "not an id": "not an id: one word of letters, digits and . _ : / # @ + = ~ -, at most 100, or a whole number",
};

/** One line for an import report: the values left out, by name and file. "" when none. */
export function refsLeftOutLine(left: ReadonlyArray<{ file: string; names: readonly string[]; why: RefLeftOut }>, printable: (v: unknown, max: number) => string): string {
  const n = left.reduce((a, x) => a + x.names.length, 0);
  if (!n) return "";
  const shown = left.slice(0, 3).map((x) => `${x.names.join(", ")} in ${printable(x.file, 120)} (${LEFT_OUT_WHY[x.why]})`).join("; ");
  return `${n} reference id${n === 1 ? "" : "s"} from file headers (receipt, request_id and the like) ${n === 1 ? "was" : "were"} left out: ${shown}${left.length > 3 ? `; and ${left.length - 3} more` : ""}.`;
}
