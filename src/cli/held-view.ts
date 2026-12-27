// What `monomem review held` prints, built from plain data, so the local store and a server reached with --server
// (held-remote.ts) print exactly the same. Held text may be hostile: every field goes through printable / printableBlock,
// so no terminal control code reaches the screen.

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

export function printHeldList(items: HeldView[]): void {
  if (items.length === 0) {
    console.log("No held writes.");
    return;
  }
  for (const q of items) {
    const what = q.op === "update" ? `update of #${q.target_id}` : "new note";
    console.log(`#${q.id} [${printable(q.namespace, 100)}] ${what}: ${q.title == null ? "(title unchanged)" : printable(q.title)}  (${q.created_at})`);
    if (q.claimed_writer) console.log(`    the imported file says it was written by ${printable(q.claimed_writer, 100)} (a claim)`);
    console.log(`    reasons: ${describeFindings(q.reasons)}`);
    if (q.body) {
      const shown = printableBlock(q.body.slice(0, LIST_PREVIEW)); // held text may be hostile: no terminal codes
      const preview = q.body.length > LIST_PREVIEW || q.body_cut ? shown + "…" : shown;
      console.log(`    body: ${preview.replace(/\n/g, "\n          ")}`);
    }
  }
  console.log("\nTo decide: monomem review held show <id>, then approve <id> | keep-history <id> | reject <id>  (in a terminal)");
}

/** `review held show <id>`: the held write in full, plus what was saved in its namespace since it was held. */
export function printHeldShow(q: HeldView, ctx: HeldContextView, diff: string[], casNote: string): void {
  const id = q.id;
  const what = q.op === "update" ? `update of #${q.target_id}` : "new note";
  console.log(`#${q.id} [${printable(q.namespace, 100)}] ${what}: ${q.title == null ? "(title unchanged)" : printable(q.title)}`);
  console.log(`    written ${q.created_at}${q.written_by ? ` by ${printable(q.written_by, 100)}` : ""}`);
  if (q.claimed_writer) console.log(`    the imported file says it was written by ${printable(q.claimed_writer, 100)} (a claim)`);
  console.log(`    reasons: ${describeFindings(q.reasons)}`);
  if (q.body) console.log(`    body: ${printableBlock(q.body, Number.MAX_SAFE_INTEGER).replace(/\n/g, "\n          ")}`);
  if (diff.length) console.log(`    Change, line by line (- note #${q.target_id} now, + held edit):\n${diff.map((l) => "      " + printable(l, Number.MAX_SAFE_INTEGER)).join("\n")}`);
  if (ctx.target_changed) console.log(`    Note #${q.target_id} has changed since this edit was held, so approving it will fail.`);
  if (ctx.clears) console.log(`    Approving it also clears the note's ${ctx.clears.map((c) => (c === "forget_after" ? "forget date" : c)).join(" and ")}.`);
  const n = ctx.notes.length;
  if (n === 0) {
    console.log(`\nNothing on the same topic was saved in ${printable(q.namespace, 100)} since this was held.`);
  } else {
    console.log(`\nSince this was held, ${n} newer note${n === 1 ? "" : "s"} in ${printable(q.namespace, 100)}:`);
    for (const c of ctx.notes) console.log(`    #${c.id} "${printable(c.title)}" (${c.written_by ? `agent ${printable(c.written_by, 100)}, ` : ""}${c.updated_at.slice(0, 10)})`);
  }
  console.log(`\n${casNote}`);
  console.log(`Decide: monomem review held approve ${id}${n ? ` | keep-history ${id}` : ""} | reject ${id}`);
}

/**
 * Why keep-history cannot happen ("" when it can): the checks keepQuarantineAsHistory makes, run before the typed yes so
 * nobody confirms what cannot happen.
 */
export function keepHistoryRefusal(id: number, ctx: HeldContextView | null, by: number | undefined): string {
  if (!ctx) return `no held write with id ${id}`;
  if (!ctx.notes.length) {
    return `held write #${id}: nothing newer on the same topic was saved in "${printable(ctx.namespace, 100)}" since it was held, so there is nothing to keep it as history of. Approve or reject it instead.`;
  }
  if (by !== undefined && !ctx.notes.some((n) => n.id === by)) return `note ${by} is not one of the newer related notes saved since held write #${id} was held`;
  return "";
}

export function rejectedLine(id: number, why: { reason: string; cut: boolean }): string {
  if (!why.reason) return `Rejected held write #${id}.`;
  return `Rejected held write #${id}. Reason saved${why.cut ? " (cut to 200 characters)" : ""}: "${printable(why.reason, 200)}"`;
}

export function approvedLine(id: number, noteId: number, title: string): string {
  return `Approved #${id} -> note #${noteId} "${printable(title)}"`;
}

export function keptLine(id: number, noteId: number, title: string, supersededBy: number): string {
  return `Kept #${id} as history -> note #${noteId} "${printable(title)}", replaced by note #${supersededBy}.`;
}
