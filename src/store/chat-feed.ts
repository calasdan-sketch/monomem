// Reads that tell chats about each other (multi-chat memory): who wrote lately, how many writes are held, which chat last
// changed a note, and whether another chat saved the same title. Labels and ids only, never a note's text. See docs/multi-chat.md.
import type { Store } from "../store.js";
import { currentWriter } from "../actor.js";

/** Which chat windows / tokens made changes since `sinceIso` (labels and counts only), newest first. */
export function recentActors(s: Store, sinceIso: string, namespaces?: string[]): Array<{ actor: string; written_by: string; n: number; last: string }> {
  if (namespaces && namespaces.length === 0) return [];
  const ns = namespaces ? ` AND namespace IN (${namespaces.map(() => "?").join(",")})` : "";
  const rows = s.db
    .prepare(`SELECT actor, written_by, COUNT(*) AS n, MAX(changed_at) AS last FROM change_log WHERE changed_at >= ?${ns} GROUP BY actor, written_by ORDER BY last DESC LIMIT 50`)
    .all(sinceIso, ...(namespaces ?? [])) as Array<{ actor: string; written_by: string; n: number; last: string }>;
  return rows.map((r) => ({ actor: r.actor ?? "", written_by: r.written_by ?? "", n: Number(r.n), last: r.last }));
}

/** How many writes are held for a person in these namespaces (undefined = all). Counts only, no text. */
export function heldCount(s: Store, namespaces?: string[]): number {
  if (namespaces && namespaces.length === 0) return 0;
  const ns = namespaces ? ` AND namespace IN (${namespaces.map(() => "?").join(",")})` : "";
  return Number((s.db.prepare(`SELECT COUNT(*) AS c FROM quarantine WHERE 1 = 1${ns}${s.ceilingSql()}`).get(...(namespaces ?? [])) as { c: number }).c);
}

/** The actor (chat label or token label) of the newest change to a note; "" when unknown. */
export function lastActorOf(s: Store, noteId: number): string {
  const r = s.db.prepare("SELECT actor FROM change_log WHERE note_id = ? ORDER BY seq DESC LIMIT 1").get(noteId) as { actor: string } | undefined;
  return r?.actor ?? "";
}

/**
 * A live note in the same namespace with the same title (ignoring case and spacing) created in the last `days` days by another
 * chat or writer than the one that made `noteId`. Ids and labels only. A plain title match, not a similarity score.
 */
export function sameTitleElsewhere(s: Store, noteId: number, days = 14): { id: number; by: string } | null {
  const me = s.db.prepare("SELECT namespace, title, created_at FROM notes WHERE id = ?").get(noteId) as { namespace: string; title: string; created_at: string } | undefined;
  if (!me || !me.title.trim()) return null;
  const since = new Date(Date.parse(me.created_at) - days * 86_400_000).toISOString();
  const mine = lastActorOf(s, noteId) || currentWriter();
  const rows = s.db
    .prepare("SELECT id, written_by, created_by, title FROM notes WHERE id <> ? AND namespace = ? AND archived_at IS NULL AND superseded_by IS NULL AND created_at >= ? ORDER BY id DESC LIMIT 200")
    .all(noteId, me.namespace, since) as Array<{ id: number; written_by: string; created_by: string; title: string }>;
  const norm = (t: string): string => t.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  const want = norm(me.title);
  for (const r of rows) {
    if (norm(r.title) !== want) continue;
    if (!s.readVisible(r.id, { hideArchived: true })) continue; // a note this caller may not read is not mentioned
    const by = (s.db.prepare("SELECT actor FROM change_log WHERE note_id = ? AND kind = 'created' ORDER BY seq ASC LIMIT 1").get(r.id) as { actor: string } | undefined)?.actor || r.created_by || r.written_by;
    if (by && by === mine) continue; // your own earlier note is not "another chat"
    return { id: r.id, by };
  }
  return null;
}

/** _meta rows whose key starts with `prefix` (the soft work claims keep one small JSON value per claim here). */
export function metaRows(s: Store, prefix: string): Array<{ key: string; value: string }> {
  return s.db.prepare("SELECT key, value FROM _meta WHERE key LIKE ?").all(prefix + "%") as Array<{ key: string; value: string }>;
}

/** Remove one _meta row. */
export function deleteMeta(s: Store, key: string): void {
  s.db.prepare("DELETE FROM _meta WHERE key = ?").run(key);
}

/** The writers (as `written_by` names, the ones rollback takes) with the most changes since `sinceIso`, busiest first. Names and counts only. */
export function busiestWriters(s: Store, sinceIso: string, limit = 8): Array<{ writer: string; n: number }> {
  const rows = s.db
    .prepare("SELECT written_by AS writer, COUNT(*) AS n FROM change_log WHERE changed_at >= ? AND written_by <> '' GROUP BY written_by ORDER BY n DESC, writer ASC LIMIT ?")
    .all(sinceIso, limit) as Array<{ writer: string; n: number }>;
  return rows.map((r) => ({ writer: r.writer, n: Number(r.n) }));
}
