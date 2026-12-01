// `monomem who` and `monomem say`: see which chat windows have been writing, and give every chat one line from a person.
// (`monomem tail` is `monomem watch`: the live feed.) Chat labels are claims (src/chat.ts), not logins.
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

/** `monomem send <chat|app> "text"`: a directed message, read only when that chat asks (memory_catch_up action=inbox). */
export async function sendCmd(args: string[]): Promise<void> {
  const [to, ...rest] = args.filter((a) => !a.startsWith("--"));
  const text = rest.join(" ").trim();
  if (!to || !text) {
    console.error('Usage: monomem send <chat|app> "text"   e.g. monomem send claude-code@7f3a "use the staging DB" (see who: monomem who). Read only when the chat calls memory_catch_up with action=inbox.');
    process.exit(1);
  }
  const { DB_PATH } = await import("../config.js");
  const { Store, ValidationError } = await import("../store.js");
  const { sendMessage } = await import("../messages.js");
  const store = new Store(DB_PATH);
  try {
    const m = sendMessage(store, to, text, "cli");
    console.log(`Sent to ${m.to}. It is not pushed into any chat: ${m.to.includes("@") ? "that chat" : "each window of that app"} sees a count at its next catch-up and reads the text only by asking (action=inbox). It expires in ${Math.round((Date.parse(m.until) - Date.parse(m.at)) / 3_600_000)} hours.`);
  } catch (e) {
    if (e instanceof ValidationError) {
      console.error(`Not sent: ${e.message}`);
      process.exit(1);
    }
    throw e;
  } finally {
    store.close();
  }
}

/** `monomem leaves`: the self-test that shows nothing leaves this computer by default (src/leaves.ts). Exit 1 if something tried to. */
export async function leavesCmd(): Promise<void> {
  const { runLeaves, renderLeaves } = await import("../leaves.js");
  const r = await runLeaves();
  for (const l of renderLeaves(r)) console.log(l);
  if (!r.canaryCaught || r.outbound.length || r.paths.some((p) => !p.ok)) process.exitCode = 1;
}
