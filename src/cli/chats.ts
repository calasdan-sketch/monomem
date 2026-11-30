// `monomem who` and `monomem say`: see which chat windows have been writing, and give every chat one line from a person.
// (`monomem tail` is `monomem watch`: the live feed.) Chat labels are claims (src/chat.ts), not logins.
import { existsSync } from "node:fs";
import { printable } from "../security.js";
import { recentActors } from "../store/chat-feed.js";

const DAY_MS = 86_400_000;

function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`;
}

/** The lines `monomem who` prints for rows from Store.recentActors. Exported so a test can check them without a terminal. */
export function whoLines(rows: Array<{ actor: string; written_by: string; n: number; last: string }>, now = Date.now()): string[] {
  if (!rows.length) return ["No chat has written to memory in the last 24 hours.", "(Chats that only read are not listed: Monomem records writes, not reads, here.)"];
  const out = ["Who wrote to memory in the last 24 hours (a chat name is a claim by the app, not a login):"];
  for (const r of rows) out.push(`  ${printable(r.actor || r.written_by || "unknown", 60).padEnd(26)} ${String(r.n).padStart(4)} change${r.n === 1 ? " " : "s"}  last ${ago(r.last, now)}`);
  return out;
}

export async function whoCmd(): Promise<void> {
  const { DB_PATH } = await import("../config.js");
  const { Store } = await import("../store.js");
  const store = new Store(DB_PATH);
  try {
    for (const l of whoLines(recentActors(store, new Date(Date.now() - DAY_MS).toISOString()))) console.log(l);
  } finally {
    store.close();
  }
}

/** `monomem say "use the staging DB today"`: a note tagged broadcast that expires in a day. Written as the person (the `cli` writer). */
export async function sayCmd(args: string[]): Promise<void> {
  const text = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  if (!text) {
    console.error('Usage: monomem say "one line for every chat"   (a note tagged "broadcast" that expires in a day; chats see it in their Inbox line and in memory_catch_up)');
    process.exit(1);
  }
  const { DB_PATH } = await import("../config.js");
  const { Store, ValidationError, QuarantinedError } = await import("../store.js");
  const store = new Store(DB_PATH);
  try {
    const n = store.create({ title: text.replace(/\s+/g, " ").slice(0, 60), body: text, tags: ["broadcast"], forget_after: 1 });
    console.log(`Said #${n.id}: every chat will see a new change on its next reply, and it is read with memory_catch_up. It expires in 1 day (monomem forget ${n.id} removes it sooner).`);
  } catch (e) {
    if (e instanceof QuarantinedError) {
      console.log(`Held, not saved: ${e.message}. Review it with: monomem review held`);
      process.exit(3);
    }
    if (e instanceof ValidationError) {
      console.error(`Not saved: ${e.message}`);
      process.exit(1);
    }
    throw e;
  } finally {
    store.close();
  }
}

/** Words people type first that are not commands; each names the real command. Merged into VERB_HINTS in cli.ts. */
export const GUESSED_WORD_HINTS: Record<string, string> = {
  remember: "There is no 'remember' command. To save a note: monomem add \"text\"",
  save: "There is no 'save' command. To save a note: monomem add \"text\"",
  note: "There is no 'note' command. To save a note: monomem add \"text\"   (read one: monomem show <id>)",
  find: "There is no 'find' command. To search your notes: monomem search \"words\"",
  query: "There is no 'query' command. To search your notes: monomem search \"words\"",
  remove: "There is no 'remove' command. To hide a note: monomem archive <id>   (to forget it: monomem forget <id>)",
  list: "There is no 'list' command. To list your notes: monomem ls",
  status: "There is no 'status' command. To check that everything works: monomem check",
};

/** The two lines `monomem` starts with before any data exists (a first-time visitor), else "". Creates nothing. */
export function firstRunLines(dbPath: string): string {
  return existsSync(dbPath) ? "" : "New here?  monomem demo --open   shows what it does in 60 seconds.\n           monomem setup       connects your agents (shows the change, asks first).\n";
}
