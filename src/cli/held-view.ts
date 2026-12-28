// What `monomem review held` prints, built from plain data, so the local store and a server reached with --server
// (held-remote.ts) print the same. Held text may be hostile, and so may a server: EVERY field, whatever its type, goes
// through printable / printableBlock (no terminal control code reaches the screen), and a field of the wrong type from a
// server reads as empty instead of throwing. With --server the next-step hints carry `--server <url>` too, so copying
// one acts on that server, never on this computer's own queue.

import { describeFindings } from "../lint-describe.js";
import type { LintFinding } from "../lint.js";
import { printable, printableBlock } from "../security.js";

/** One held write as the store's listQuarantine / getQuarantine and GET /quarantine give it. */
export interface HeldView {
  id: number;
  op: "create" | "update";
  target_id: number | null;
  namespace: string;
  title: string | null;
  body: string | null;
  written_by?: string;
  claimed_writer?: string;
  reasons: LintFinding[];
  created_at: string;
  /** GET /quarantine?preview=N cut the body to N characters. */
  body_cut?: true;
}

/** What was saved since a write was held (Store.quarantineContext, GET /quarantine/:id/context). */
export interface HeldContextView {
  namespace: string;
  target_changed?: boolean;
  clears?: string[];
  notes: Array<{ id: number; title: string; updated_at: string; written_by: string }>;
}

export const HELD_USAGE =
  'Usage: monomem review held [list | show <id> | approve <id> | keep-history <id> [--by <note id>] | reject <id> [--reason "why"]] [--server <url>]';

/** Characters of each body the list shows. */
export const LIST_PREVIEW = 200;

/** Any field as one printable piece of text (a long cap: local values print in full, as before). */
const p = (v: unknown, max = 4000): string => printable(v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v), max);
const text = (v: unknown): string | null => (typeof v === "string" ? v : null);
/** The reasons a server sent, as the one line the local store prints; anything that is not a list of findings is left out. */
const reasonsOf = (v: unknown): string =>
  p(describeFindings((Array.isArray(v) ? v : []).filter((f): f is LintFinding => !!f && typeof f === "object").map((f) => ({ category: f.category, label: p(f.label, 200), field: p(f.field, 100) }))));
/** ` --server <url>` after each command of a hint when the queue is a server's; "" for this computer's own queue. */
const on = (server: string | undefined): string => (server ? ` --server ${p(server, 300)}` : "");

export function printHeldList(items: HeldView[], server?: string): void {
  if (items.length === 0) {
    console.log("No held writes.");
    return;
  }
  for (const q of items) {
    const what = q.op === "update" ? `update of #${p(q.target_id)}` : "new note";
    const title = text(q.title);
    console.log(`#${p(q.id)} [${p(q.namespace, 100)}] ${what}: ${title === null ? "(title unchanged)" : p(title, 120)}  (${p(q.created_at, 40)})`);
    if (q.claimed_writer) console.log(`    the imported file says it was written by ${p(q.claimed_writer, 100)} (a claim)`);
    console.log(`    reasons: ${reasonsOf(q.reasons)}`);
    const body = text(q.body);
    if (body) {
      const shown = printableBlock(body.slice(0, LIST_PREVIEW)); // held text may be hostile: no terminal codes
      const preview = body.length > LIST_PREVIEW || q.body_cut ? shown + "…" : shown;
      console.log(`    body: ${preview.replace(/\n/g, "\n          ")}`);
    }
  }
  const s = on(server);
  console.log(`\nTo decide: monomem review held show <id>${s}, then approve <id>${s} | keep-history <id>${s} | reject <id>${s}  (in a terminal)`);
}

/** `review held show <id>`: the held write in full, plus what was saved in its namespace since it was held. */
export function printHeldShow(q: HeldView, ctx: HeldContextView, diff: string[], casNote: string, server?: string): void {
  const id = p(q.id);
  const what = q.op === "update" ? `update of #${p(q.target_id)}` : "new note";
  const title = text(q.title);
  console.log(`#${id} [${p(q.namespace, 100)}] ${what}: ${title === null ? "(title unchanged)" : p(title, 120)}`);
  console.log(`    written ${p(q.created_at, 40)}${q.written_by ? ` by ${p(q.written_by, 100)}` : ""}`);
  if (q.claimed_writer) console.log(`    the imported file says it was written by ${p(q.claimed_writer, 100)} (a claim)`);
  console.log(`    reasons: ${reasonsOf(q.reasons)}`);
  const body = text(q.body);
  if (body) console.log(`    body: ${printableBlock(body, Number.MAX_SAFE_INTEGER).replace(/\n/g, "\n          ")}`);
  const lines = Array.isArray(diff) ? diff : [];
  if (lines.length) console.log(`    Change, line by line (- note #${p(q.target_id)} now, + held edit):\n${lines.map((l) => "      " + p(l, Number.MAX_SAFE_INTEGER)).join("\n")}`);
  if (ctx.target_changed === true) console.log(`    Note #${p(q.target_id)} has changed since this edit was held, so approving it will fail.`);
  const clears = Array.isArray(ctx.clears) ? ctx.clears : [];
  if (clears.length) console.log(`    Approving it also clears the note's ${clears.map((c) => (c === "forget_after" ? "forget date" : p(c, 40))).join(" and ")}.`);
  const notes = Array.isArray(ctx.notes) ? ctx.notes : [];
  const n = notes.length;
  if (n === 0) {
    console.log(`\nNothing on the same topic was saved in ${p(q.namespace, 100)} since this was held.`);
  } else {
    console.log(`\nSince this was held, ${n} newer note${n === 1 ? "" : "s"} in ${p(q.namespace, 100)}:`);
    for (const c of notes) console.log(`    #${p(c?.id)} "${p(c?.title, 120)}" (${c?.written_by ? `agent ${p(c.written_by, 100)}, ` : ""}${p(String(c?.updated_at ?? "").slice(0, 10))})`);
  }
  console.log(`\n${p(casNote, 1000)}`);
  const s = on(server);
  console.log(`Decide: monomem review held approve ${id}${s}${n ? ` | keep-history ${id}${s}` : ""} | reject ${id}${s}`);
}

/**
 * Why keep-history cannot happen ("" when it can): the checks keepQuarantineAsHistory makes, run before the typed yes so
 * nobody confirms what cannot happen.
 */
export function keepHistoryRefusal(id: number, ctx: HeldContextView | null, by: number | undefined): string {
  if (!ctx) return `no held write with id ${id}`;
  const notes = Array.isArray(ctx.notes) ? ctx.notes : [];
  if (!notes.length) {
    return `held write #${id}: nothing newer on the same topic was saved in "${p(ctx.namespace, 100)}" since it was held, so there is nothing to keep it as history of. Approve or reject it instead.`;
  }
  if (by !== undefined && !notes.some((n) => n?.id === by)) return `note ${by} is not one of the newer related notes saved since held write #${id} was held`;
  return "";
}

export function rejectedLine(id: number, why: { reason: string; cut: boolean }): string {
  if (!why.reason) return `Rejected held write #${id}.`;
  return `Rejected held write #${id}. Reason saved${why.cut ? " (cut to 200 characters)" : ""}: "${printable(why.reason, 200)}"`;
}

export function approvedLine(id: number, noteId: unknown, title: string): string {
  return `Approved #${id} -> note #${p(noteId)} "${printable(title)}"`;
}

export function keptLine(id: number, noteId: unknown, title: string, supersededBy: unknown): string {
  return `Kept #${id} as history -> note #${p(noteId)} "${printable(title)}", replaced by note #${p(supersededBy)}.`;
}
