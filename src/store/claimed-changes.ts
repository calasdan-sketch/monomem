// "The decision behind the task you hold has changed": what an agent is told about the notes its claimed tasks were built on.
// Nothing new is stored. The claim is on the task (task-core.ts), the notes behind it are its `derived_from` links, the version
// the agent was handed is in note_reads, and who replaced which version, and when, is in note_history.
// Said by catch_up (tasks.ts) and the prompt step (prompt/step.ts). Not a push: an agent hears it at its next message or check.
//
// Only proven links count. A note the agent merely read before it claimed the task is left out: most of those have nothing to
// do with the task (`monomem why <id> --touched` still lists them as "likely"). And only a link the holder or the task's own
// creator made: otherwise any app could tie its own note to somebody's task and put words in front of the agent that holds it.
// Free functions over the Store.

import type { NoteRecord, Store } from "../store.js";
import { accessLogDays } from "../store.js";
import { NEVER_SHOW_TAG } from "../reserved-tags.js";
import { neutraliseNoteText, printable } from "../security.js";
import { heldFromSessionStart } from "../taint.js";
import { LAPSED_CLAIM_MS, TAG_CLAIM, stateOf } from "../task-core.js";
import { isAgentReader, revColumn } from "./note-reads.js";
import { parseTags } from "./rows.js";

/** Claimed tasks looked at per call, the newest claims first. */
const MAX_TASKS = 50;
const TITLE_MAX = 80;
/** Reads that hand over a note's whole text. A search hit or a catch-up title is not "read". MCP logs a read under its 1.5 name. */
const FULL_READS = ["state_read", "memory_get", "GET /notes/:id", "POST /get"];

export interface ClaimedChange {
  /** Not `id`: the access log counts any object with an `id` as a read of that note. */
  task_id: number;
  note_id: number;
  what: "changed" | "archived" | "replaced";
  /** The version this writer last read or wrote; left out when that was not recorded. */
  known_rev?: number;
  /** The note's version now ("changed" only). */
  rev?: number;
  /** The replacing note, when this reader may see it. */
  replaced_by?: number;
  /** When this became news: the change, the claim, the link or a person's confirm, whichever came last. */
  at: string;
  /** The whole notice in one line: ids, versions and a neutralised title. Never note text. */
  text: string;
}

interface HeldTask {
  id: number;
  claimedAt: string;
  lapsed: boolean;
}
/** What the writer knows of a note: the version it last read or wrote (null = not recorded) and when. */
interface Known {
  rev: number | null;
  at: string;
  how: "read" | "wrote" | "claim";
}
interface Replaced {
  version: number;
  saved_at: string;
  saved_by: string;
  reason: string;
}
interface ContentRow {
  content_at: string | null;
  written_by: string;
}
type Gate = (n: NoteRecord | null) => n is NoteRecord;

const latest = (times: Array<string | null | undefined>): string => times.reduce<string>((a, b) => (b && b > a ? b : a), "");

/** The unfinished tasks `writer` claimed and did not release. Reads tags only, so it costs next to nothing when there are none. */
function heldTasks(s: Store, writer: string, now: number): HeldTask[] {
  const rows = s.db
    .prepare(`SELECT id, tags FROM notes WHERE instr(tags, '"task"') > 0 AND +archived_at IS NULL AND instr(tags, ?) > 0`) // "+": use the small task index, not the one of all live notes
    .all(`"${TAG_CLAIM}`) as Array<{ id: number; tags: string }>;
  return rows
    .map((r) => ({ id: Number(r.id), st: stateOf({ tags: parseTags(r.tags) } as NoteRecord) }))
    .filter(({ st }) => st.claim?.by === writer && st.lease !== null && st.lease.expMs > now - LAPSED_CLAIM_MS && st.status !== "done" && st.status !== "failed")
    .sort((a, b) => b.st.claim!.atMs - a.st.claim!.atMs)
    .slice(0, MAX_TASKS)
    .map(({ id, st }) => ({ id, claimedAt: new Date(st.claim!.atMs).toISOString(), lapsed: st.lease!.expMs <= now }));
}

/** The writer's last recorded whole read of a note. None while the access log is off: older rows would be out of date. */
function lastRead(s: Store, writer: string, noteId: number): Known | null {
  const rev = accessLogDays() > 0 && isAgentReader(writer) ? revColumn(s.db, "note_reads") : undefined;
  if (!rev) return null;
  const r = s.db
    .prepare(`SELECT at, ${rev} FROM note_reads WHERE note_id = ? AND writer = ? AND tool IN (${FULL_READS.map(() => "?").join(",")}) ORDER BY at DESC, rowid DESC LIMIT 1`)
    .get(noteId, writer, ...FULL_READS) as { at: string; rev: number | null } | undefined;
  return r ? { rev: r.rev === null ? null : Number(r.rev), at: r.at, how: "read" } : null;
}

/** A rollback puts text back under its original author's name, but it was not that author who did it. */
const isOwn = (r: Replaced, writer: string): boolean => r.saved_by === writer && r.reason !== "rollback";

/** The newest thing the writer knows of the note: its last read, its own last edit or the note it created, else its claim. */
function knownOf(s: Store, writer: string, n: NoteRecord, versions: Replaced[], claimedAt: string): Known {
  const own = versions.filter((r) => isOwn(r, writer)).at(-1);
  const all: Array<Known | null> = [
    n.created_by === writer ? { rev: 1, at: n.created_at, how: "wrote" } : null,
    own ? { rev: Number(own.version) + 1, at: own.saved_at, how: "wrote" } : null,
    lastRead(s, writer, n.id),
  ];
  const known = all.filter((k): k is Known => k !== null).sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return known.at(-1) ?? { rev: null, at: claimedAt, how: "claim" };
}

/** When another writer last replaced the text the writer knows, or null. A change of tags alone is not a change. */
function changedAt(writer: string, n: NoteRecord, row: ContentRow, versions: Replaced[], known: Known): string | null {
  const news = versions.filter((r) => !isOwn(r, writer) && (known.rev !== null ? Number(r.version) >= known.rev : r.saved_at > known.at));
  if (news.length) return latest(news.map((r) => r.saved_at));
  // Earlier versions are off, or the one that matters was dropped to save space: the note itself says who wrote its text last, and when.
  return row.content_at && row.written_by !== writer && n.rev > (known.rev ?? 1) && row.content_at > known.at ? row.content_at : null;
}

/** A title as plain quoted words: look-alike letters made plain, invisible characters out, no quote mark that could seem to end it. */
const quotable = (title: string): string =>
  neutraliseNoteText(printable(title.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/[\u201c-\u201f\u00ab\u00bb]/g, "'").replace(/\s+/g, " ").trim(), TITLE_MAX));

/** One linked note against what the writer knows of it; null = nothing to say. */
function noticeFor(s: Store, writer: string, task: HeldTask, n: NoteRecord, linkedAt: string, sinceIso: string | undefined, mayShow: Gate): ClaimedChange | null {
  const goneAt = n.superseded_at ?? n.archived_at;
  if (!goneAt && n.rev <= 1) return null; // never touched
  const versions = s.db.prepare("SELECT version, saved_at, saved_by, reason FROM note_history WHERE note_id = ? ORDER BY version").all(n.id) as unknown as Replaced[];
  const row = s.db.prepare("SELECT content_at, written_by FROM notes WHERE id = ?").get(n.id) as unknown as ContentRow;
  // When it became news. A person's confirm counts: a change held back until then could not be said before.
  const from = (at: string): string => latest([at, task.claimedAt, linkedAt, n.confirmed_at]);
  const isNews = (at: string): boolean => sinceIso === undefined || from(at) >= sinceIso;
  // Nothing here is newer than what was already said: stop before looking up what was read (this runs at every message).
  if (!isNews(latest([goneAt, row.content_at, ...versions.map((r) => r.saved_at)]))) return null;

  const known = knownOf(s, writer, n, versions, task.claimedAt);
  const holds = `Task #${task.id}, which you ${task.lapsed ? "claimed (the claim has run out)" : "hold"}`;
  const noun = n.obs_type === "decision" || n.tags.includes("decision") ? "decision" : "note";

  if (goneAt) {
    if (!isNews(goneAt) || n.superseded_by_writer === writer || (known.how !== "claim" && known.at > goneAt)) return null;
    const by = n.superseded_by ? s.readVisible(n.superseded_by, { hideArchived: true }) : null;
    const what = n.superseded_at ? "replaced" : "archived";
    const id = mayShow(by) ? by.id : undefined;
    if (id !== undefined && (lastRead(s, writer, id)?.at ?? "") > goneAt) return null; // it has read what took the note's place
    // No title: the note was put away, so its words are not brought back here.
    const how = what === "archived" ? "was archived" : id !== undefined ? `was replaced by #${id}. Read that one` : "was replaced by another note";
    return { task_id: task.id, note_id: n.id, what, ...(id !== undefined ? { replaced_by: id } : {}), at: from(goneAt), text: `${holds}: ${noun} #${n.id} ${how}.` };
  }

  const at = changedAt(writer, n, row, versions, known);
  if (!at || !isNews(at)) return null;
  const seen = known.rev !== null ? `changed. You ${known.how} v${known.rev}, it is at v${n.rev} now` : `changed since you may have read it (v${n.rev} now)`;
  return {
    task_id: task.id,
    note_id: n.id,
    what: "changed",
    ...(known.rev !== null ? { known_rev: known.rev } : {}),
    rev: n.rev,
    at: from(at),
    text: `${holds}: ${noun} #${n.id} "${quotable(n.title)}" ${seen}. Read it again.`,
  };
}

/**
 * The notes behind the tasks `writer` holds that another writer changed, or that were archived or replaced, since the writer last
 * read them; newest first. `sinceIso` leaves out what was already news before then: that is what makes each version said once,
 * with nothing stored. Only tasks and notes the caller can see now (readVisible: ceiling, distrust list; `namespaces`), and
 * nothing about a note that is held, flagged or never-show.
 */
export function claimedChangesOf(s: Store, writer: string, opts: { sinceIso?: string; namespaces?: string[]; now?: number } = {}): ClaimedChange[] {
  const { namespaces, sinceIso } = opts;
  if (!writer || (namespaces && namespaces.length === 0)) return [];
  const tasks = heldTasks(s, writer, opts.now ?? Date.now());
  if (!tasks.length) return [];
  const enforce = s.confirmSettings().mode === "enforce";
  const inScope = (n: NoteRecord | null): n is NoteRecord => n !== null && (!namespaces || namespaces.includes(n.namespace));
  const mayShow: Gate = (n): n is NoteRecord => inScope(n) && !heldFromSessionStart(n, enforce) && !n.tags.includes(NEVER_SHOW_TAG);
  const links = s.db.prepare("SELECT derived_from, added_at, added_by FROM note_links WHERE note_id = ?");
  const out: ClaimedChange[] = [];
  for (const task of tasks) {
    // The task is named by number only, so a held one still counts: else a link to an unconfirmed note would silence it.
    const t = s.readVisible(task.id, { hideArchived: true });
    if (!inScope(t)) continue;
    const parents = links.all(task.id) as Array<{ derived_from: number; added_at: string; added_by: string }>;
    for (const p of parents) {
      if (p.added_by !== writer && p.added_by !== t.created_by) continue;
      const n = s.readVisible(Number(p.derived_from)); // gate-ok: the gate decides; an archived note is reported by id only
      const c = mayShow(n) ? noticeFor(s, writer, task, n, p.added_at, sinceIso, mayShow) : null;
      if (c) out.push(c);
    }
  }
  return out.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.task_id - b.task_id || a.note_id - b.note_id));
}
