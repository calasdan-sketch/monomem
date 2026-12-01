// E7: `monomem rollback` with no writer. Who has been writing lately, with the exact command to copy. Names and counts only.
import type { Store } from "../store.js";
import { parseSince } from "../rollback.js";
import { busiestWriters } from "../store/chat-feed.js";
import { printable } from "../security.js";

/** "24h" -> "the last 24 hours"; an ISO time -> "since <time>". */
function windowWords(since: string): string {
  const m = /^(\d+)\s*([mhdw])$/i.exec(since.trim());
  if (!m) return `since ${printable(since, 40)}`;
  const unit = { m: "minute", h: "hour", d: "day", w: "week" }[m[2].toLowerCase() as "m" | "h" | "d" | "w"];
  return `the last ${m[1]} ${unit}${m[1] === "1" ? "" : "s"}`;
}

/** The lines to print. Throws SupersedeError (a bad --since) like the rollback preview does. */
export function busiestWriterLines(store: Store, since: string): string[] {
  const rows = busiestWriters(store, parseSince(since));
  const when = windowWords(since);
  if (!rows.length) return [`No writer changed memory in ${when}. Try a longer window: monomem rollback --since 7d`];
  const width = Math.max(...rows.map((r) => printable(r.writer, 60).length));
  return [
    `Busiest writers in ${when}:`,
    ...rows.map((r) => `  ${printable(r.writer, 60).padEnd(width)}  ${String(r.n).padStart(4)} change${r.n === 1 ? "" : "s"}`),
    `To undo one writer's changes (it shows the plan first and asks): monomem rollback --writer ${printable(rows[0].writer, 60)} --since ${since}`,
  ];
}
