// Who else was handed the notes a writer rollback is about to undo.
//
// Rolling back a writer takes its notes away, but not the work another app did after reading them. This lists, per reader,
// the notes it was handed since the rollback's start time, so a person knows which apps and sessions to go and check.
// Same records as `monomem why <id> --touched` (blast-radius.ts): the access log's note ids and the session-start receipts.
// Read-only; reader names, note ids and session ids only, never note text.
//
// Honest limits, printed with the list: only recorded reads count (see TOUCHED_NOT_RECORDED), and a note the writer CHANGED
// may have been read between the start time and the change, when it still held the good text. It is the set to check, not proof.
import { readsFor } from "./blast-radius.js";
import type { RollbackPlan } from "./rollback.js";
import { safe } from "./supersede-text.js";
import { accessLogDays, type Store } from "./store.js";
import { nameIs, stdioFamily } from "./trust.js";

export interface RollbackReader {
  /** The server-stamped reader, or the app a session start reported. */
  reader: string;
  /** Notes in this plan it was handed since the start time. */
  notes: number[];
  last_at: string;
  /** Session ids, for session starts that showed one of the notes. */
  sessions: string[];
}

/** How many readers, and how many note ids per reader, the plain-text preview prints (the JSON has all of them). */
const TEXT_MAX = 20;

/** Readers other than the writer, of the notes the plan archives or puts back, since the plan's start time. Busiest first. */
export function rollbackReaders(store: Store, plan: RollbackPlan, namespaces?: string[]): RollbackReader[] {
  const family = stdioFamily(plan.writer);
  const by = new Map<string, { notes: Set<number>; last_at: string; sessions: Set<string> }>();
  for (const a of plan.actions) {
    if (a.action !== "archive" && a.action !== "restore") continue;
    for (const r of readsFor(store, a.id, namespaces)) {
      if (r.at < plan.since || nameIs(r.reader, plan.writer, family)) continue;
      const e = by.get(r.reader) ?? { notes: new Set<number>(), last_at: r.at, sessions: new Set<string>() };
      e.notes.add(a.id);
      if (r.at > e.last_at) e.last_at = r.at;
      if (r.session_id) e.sessions.add(r.session_id);
      by.set(r.reader, e);
    }
  }
  return [...by.entries()]
    .map(([reader, e]) => ({ reader, notes: [...e.notes].sort((x, y) => x - y), last_at: e.last_at, sessions: [...e.sessions] }))
    .sort((x, y) => y.notes.length - x.notes.length || (x.reader < y.reader ? -1 : 1));
}

/** The "read by" paragraph of the rollback preview. Empty when the plan undoes no note text. */
export function readersText(plan: RollbackPlan, readers: RollbackReader[]): string[] {
  if (!plan.actions.some((a) => a.action === "archive" || a.action === "restore")) return [];
  if (readers.length === 0) {
    return [
      accessLogDays() === 0
        ? "Read by: unknown. The access log is off (MONOMEM_ACCESS_LOG_DAYS=0), so reads of these notes were not recorded."
        : `Read by: no other app is recorded reading these notes since then (reads are kept ${accessLogDays()} day(s)).`,
    ];
  }
  const few = (ids: Array<number | string>): string => ids.slice(0, TEXT_MAX).join(", ") + (ids.length > TEXT_MAX ? ` and ${ids.length - TEXT_MAX} more` : "");
  return [
    `Read by ${readers.length} other app(s) since then. The rollback does not undo work they did with these notes; check it:`,
    ...readers.slice(0, TEXT_MAX).map(
      (r) =>
        `  - ${safe(r.reader, 60)}: note${r.notes.length === 1 ? "" : "s"} ${few(r.notes)}, last read ${r.last_at}` +
        (r.sessions.length ? `, session${r.sessions.length === 1 ? "" : "s"} ${few(r.sessions.map((s) => safe(s, 40)))}` : "")
    ),
    ...(readers.length > TEXT_MAX ? [`  ... and ${readers.length - TEXT_MAX} more (see the JSON)`] : []),
    "`monomem why <id> --touched` shows what was saved after each read. Only recorded reads are listed, and a note this writer " +
      "changed may have been read before the change, when it still held the earlier text.",
  ];
}
