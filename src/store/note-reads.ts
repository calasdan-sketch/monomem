// Which notes each recorded read handed out (plan C23, "what did this bad note touch"). One row per note id in a read the
// access log counted: when, the server-stamped reader, and the tool or route. Ids and names only, never note text or titles.
// Kept on the access-log clock (MONOMEM_ACCESS_LOG_DAYS; 0 = nothing is recorded). A side table created on first use with
// CREATE TABLE IF NOT EXISTS (like receipts.ts), so SCHEMA_VERSION does not move and 1.5.0 still opens the database.
// `rev` is the version of the note that read handed out, taken from the reply itself and never looked up afterwards (the note
// may have changed by then). NULL = not recorded: a read from before the column existed, one made by an older Monomem, or a
// reply that does not say which version it shows. It is an added column, so older versions still open the database and write
// their rows (without it). Only recording adds it; looking at the log never changes the table.
// Imports nothing at runtime from the store, so it sits in no import cycle (test/import-cycles.test.ts).
//
// Only an agent's reads are recorded: app keys and local apps (stdio, stdio:<app>). The owner's own reads are not: the main
// key the dashboard uses ("primary") and the person at the terminal (cli), so opening your own dashboard never shows up as
// a "proven read" of a note. Server-side markers (server, capture, runner, import:claude) are not readers either.
// One read is one multi-row INSERT (it used to be one statement, and one synced commit, per id: reads were 4-30x slower).
// Size: about 145 bytes per row with its two indexes (measured, round 4, plus a byte or two for the version), so 200 ids, the cap per read, is about 29 KB;
// heavy use (about 43 MB per 30 days measured) is bounded by MONOMEM_ACCESS_LOG_DAYS.

import type { DatabaseSync } from "node:sqlite";
import { WRITER_MARKERS } from "../actor.js";

const SCHEMA = `CREATE TABLE IF NOT EXISTS note_reads (
  at TEXT NOT NULL,
  writer TEXT NOT NULL,
  tool TEXT NOT NULL,
  note_id INTEGER NOT NULL,
  rev INTEGER
);
CREATE INDEX IF NOT EXISTS idx_note_reads_note ON note_reads(note_id, at);
CREATE INDEX IF NOT EXISTS idx_note_reads_at ON note_reads(at);`;

/** Note ids recorded per read at most: a long list is still one read, and the table must not grow with page size. */
export const NOTE_READS_MAX_PER_READ = 200;
/** Tools and routes whose numeric ids are not note ids (held writes have their own ids). */
const NOT_NOTE_IDS = /quarantine|held/i;

type ReadTable = "note_reads" | "memory_receipts";
/** The table's column names; empty when there is no such table yet. */
function columnsOf(db: DatabaseSync, table: ReadTable): Set<string> {
  return new Set((db.prepare("SELECT name FROM pragma_table_info(?)").all(table) as Array<{ name: string }>).map((c) => c.name));
}

/** The SELECT expression for a row's version: NULL while an older database has no such column. Undefined: no table yet. */
export function revColumn(db: DatabaseSync, table: ReadTable): "rev" | "NULL AS rev" | undefined {
  const cols = columnsOf(db, table);
  return cols.size ? (cols.has("rev") ? "rev" : "NULL AS rev") : undefined;
}

/** Add the version column to a table made by an older version. Its rows stay, with no version. Call before writing one. */
export function addRevColumn(db: DatabaseSync, table: ReadTable): void {
  if (columnsOf(db, table).has("rev")) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN rev INTEGER`);
  } catch (e) {
    if (!columnsOf(db, table).has("rev")) throw e; // else another process added it between the look and the change
  }
}

/** A version number as a reply carried it, or null when it carried none. */
export const revOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);

const ready = new WeakSet<DatabaseSync>();
function ensure(db: DatabaseSync): void {
  if (ready.has(db)) return;
  db.exec(SCHEMA);
  addRevColumn(db, "note_reads");
  ready.add(db);
}

/** Whether this reader's reads are recorded: an app key or a local app, not the owner (primary, cli) or a server marker. */
export function isAgentReader(writer: string): boolean {
  if (writer === "stdio" || writer.startsWith("stdio:")) return true;
  return writer !== "" && writer !== "primary" && !(WRITER_MARKERS as readonly string[]).includes(writer);
}

let failSaid = false;

/**
 * Record the notes one read handed out: [note id, the version handed out (null = the reply does not say)], each id once.
 * Called inside Store.logAccess's best-effort write; never throws.
 */
export function recordNoteReads(db: DatabaseSync, at: string, writer: string, tool: string, notes: Iterable<readonly [id: number, rev: number | null]>): void {
  if (NOT_NOTE_IDS.test(tool) || !isAgentReader(writer)) return;
  const list = [...notes].filter(([id]) => Number.isSafeInteger(id) && id > 0).slice(0, NOTE_READS_MAX_PER_READ);
  if (!list.length) return;
  try {
    ensure(db);
    db.prepare("INSERT INTO note_reads (at, writer, tool, note_id, rev) SELECT ?, ?, ?, value ->> 0, value ->> 1 FROM json_each(?)").run(at, writer, tool, JSON.stringify(list));
  } catch (e) {
    ready.delete(db); // the table or column may have gone with a rolled-back transaction: look again next time
    // The read and its access-log row stand; only "what did this note touch" misses this read. Said once per process.
    if (failSaid) return;
    failSaid = true;
    process.stderr.write(`[monomem] could not record which notes a read handed out (${(e as Error).message}); "what did this touch" may miss reads. Shown once.
`);
  }
}

/** Drop rows older than `cutoff` (ISO). Runs with the access-log sweep. */
export function purgeNoteReads(db: DatabaseSync, cutoff: string): void {
  if (columnsOf(db, "note_reads").size) db.prepare("DELETE FROM note_reads WHERE at < ?").run(cutoff);
}

export interface NoteRead {
  at: string;
  writer: string;
  tool: string;
  /** The version of the note this read handed out; null = not recorded. */
  rev: number | null;
}

/** Every recorded read of one note, oldest first. */
export function readsOf(db: DatabaseSync, noteId: number): NoteRead[] {
  const rev = revColumn(db, "note_reads");
  return rev ? (db.prepare(`SELECT at, writer, tool, ${rev} FROM note_reads WHERE note_id = ? ORDER BY at, rowid`).all(noteId) as unknown as NoteRead[]) : [];
}

/** Versions listed per reader at most (the newest reads). */
const REVS_MAX = 20;
export interface ReadVersions {
  /** The version the reader's last read handed out; null = not recorded. */
  last_rev: number | null;
  /** Each recorded version it was handed, in the order last read (the 20 latest). */
  revs: number[];
  /** Reads with no version recorded. Never guessed. */
  reads_without_version: number;
  /** The same in words: "read v3, now v5". */
  version: string;
}

/** What one reader was handed, against the note's version now. `reads`: oldest first; `n` = how many reads that entry stands for. */
export function readVersions(reads: Array<{ rev: number | null; n?: number }>, now: number): ReadVersions {
  const known = new Set<number>();
  let missing = 0;
  for (const r of reads) {
    if (r.rev === null) missing += r.n ?? 1;
    else {
      known.delete(r.rev); // re-insert: the order is by last read
      known.add(r.rev);
    }
  }
  const revs = [...known];
  const last = revs.at(-1);
  const list = revs.length > 3 ? `${revs.length} versions, the latest v${last}` : revs.map((v) => `v${v}`).join(", ");
  const version =
    last === undefined
      ? "version not recorded"
      : `read ${list}${last === now ? " (the current version)" : `, now v${now}`}${missing ? `; version not recorded for ${missing} other read${missing === 1 ? "" : "s"}` : ""}`;
  return { last_rev: reads.at(-1)?.rev ?? null, revs: revs.slice(-REVS_MAX), reads_without_version: missing, version };
}
