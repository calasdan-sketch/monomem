// Who read a note and when, from note_reads (written with each access_log row). Bounded; no note text, no query text.
// Only app and agent readers are recorded (the owner's own shell reads are not), and rows older than the access-log window
// are gone. Free function over the database handle.
import type { DatabaseSync } from "node:sqlite";
import { readVersions, revColumn, type ReadVersions } from "./note-reads.js";

export const READERS_MAX = 50;
export const RECENT_MAX = 20;

/** Per reader: when it read the note, and which version it was handed ("read v3, now v5"). */
export interface ReaderSummary extends ReadVersions { writer: string; reads: number; first_at: string; last_at: string; tools: string[] }
export interface Readers { readers: ReaderSummary[]; recent: Array<{ at: string; writer: string; tool: string; rev: number | null }>; total_reads: number; truncated: boolean }

export function readersOf(db: DatabaseSync, noteId: number, currentRev: number): Readers {
  const rev = revColumn(db, "note_reads");
  if (!rev || !Number.isSafeInteger(noteId)) return { readers: [], recent: [], total_reads: 0, truncated: false };
  const rows = db
    .prepare("SELECT writer, COUNT(*) AS reads, MIN(at) AS first_at, MAX(at) AS last_at, GROUP_CONCAT(DISTINCT tool) AS tools FROM note_reads WHERE note_id = ? GROUP BY writer ORDER BY last_at DESC LIMIT ?")
    .all(noteId, READERS_MAX + 1) as Array<{ writer: string; reads: number; first_at: string; last_at: string; tools: string | null }>;
  const recent = db.prepare(`SELECT at, writer, tool, ${rev} FROM note_reads WHERE note_id = ? ORDER BY at DESC, rowid DESC LIMIT ?`).all(noteId, RECENT_MAX) as Readers["recent"];
  // One row per reader and version, the last read last.
  const versions = new Map<string, Array<{ rev: number | null; n: number }>>();
  for (const v of db
    .prepare(`SELECT writer, rev, COUNT(*) AS n FROM (SELECT writer, at, rowid AS r, ${rev} FROM note_reads WHERE note_id = ?) WHERE writer IN (SELECT value FROM json_each(?)) GROUP BY writer, rev ORDER BY MAX(at), MAX(r)`)
    .all(noteId, JSON.stringify(rows.map((r) => r.writer))) as Array<{ writer: string; rev: number | null; n: number }>) {
    const list = versions.get(v.writer);
    if (list) list.push(v);
    else versions.set(v.writer, [v]);
  }
  const readers = rows.slice(0, READERS_MAX).map((r) => ({
    writer: r.writer,
    reads: Number(r.reads),
    first_at: r.first_at,
    last_at: r.last_at,
    tools: (r.tools ?? "").split(",").filter(Boolean).slice(0, 10),
    ...readVersions(versions.get(r.writer) ?? [], currentRev),
  }));
  return { readers, recent, total_reads: readers.reduce((s, r) => s + r.reads, 0), truncated: rows.length > READERS_MAX };
}
