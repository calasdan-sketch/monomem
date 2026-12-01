// Directed messages: a person (`monomem send <chat|app> "text"`) leaves one short note for one chat or app. It is read only when
// that chat asks (memory_catch_up action=inbox). It is never put in the Inbox line or the server instructions (those hold counts
// and labels only), it is untrusted data when it is shown, it expires on its own, and it is kept in the _meta table (no schema
// change). A target is a chat label ("claude-code@7f3a") or an app ("claude-code" / "stdio:claude-code": every window of it).
import { randomBytes } from "node:crypto";
import type { Store } from "./store.js";
import { ValidationError } from "./errors.js";
import { deleteMeta, metaRows } from "./store/chat-feed.js";

export const MSG_DEFAULT_HOURS = 24;
export const MSG_MAX_HOURS = 168;
export const MSG_MAX_PENDING = 100;
const TEXT_MAX = 500;
const PREFIX = "msg:";

export interface DirectedMessage { id: string; to: string; from: string; text: string; at: string; until: string; seen: string[] }

const clean = (s: unknown, max: number): string =>
  // eslint-disable-next-line no-control-regex
  (typeof s === "string" ? s.normalize("NFKC").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim() : "").slice(0, max);

const parse = (raw: string): DirectedMessage | null => {
  try {
    const m = JSON.parse(raw) as DirectedMessage;
    return typeof m.id === "string" && typeof m.to === "string" && typeof m.text === "string" && typeof m.until === "string" && Array.isArray(m.seen) ? m : null;
  } catch {
    return null;
  }
};

/** Live messages; expired ones are removed here. */
function live(store: Store, now: number): DirectedMessage[] {
  const out: DirectedMessage[] = [];
  for (const r of metaRows(store, PREFIX)) {
    const m = parse(r.value);
    if (m && Date.parse(m.until) > now) out.push(m);
    else deleteMeta(store, r.key);
  }
  return out;
}

/** "stdio:claude-code" and "Claude-Code" both mean the app claude-code; "claude-code@7f3a" means one window. */
const target = (to: string): string => to.replace(/^stdio:/i, "").toLowerCase();
const forChat = (m: DirectedMessage, chat: string): boolean => {
  const c = chat.toLowerCase();
  return m.to === c || (!m.to.includes("@") && c.split("@")[0] === m.to);
};

/** Leave a message. Throws ValidationError for a bad target or empty text. */
export function sendMessage(store: Store, toIn: unknown, textIn: unknown, from: string, hoursIn?: number, now = Date.now()): DirectedMessage {
  const to = target(clean(toIn, 80));
  const text = clean(textIn, TEXT_MAX);
  if (!to || !/^[a-z0-9._@-]+$/.test(to)) throw new ValidationError('send needs a target: a chat ("claude-code@7f3a") or an app ("claude-code")');
  if (!text) throw new ValidationError("send needs some text");
  if (live(store, now).length >= MSG_MAX_PENDING) throw new ValidationError(`${MSG_MAX_PENDING} messages are already waiting: they expire by themselves`);
  const hours = Math.min(MSG_MAX_HOURS, Math.max(1, Math.round(hoursIn ?? MSG_DEFAULT_HOURS)));
  const m: DirectedMessage = { id: `${now.toString(36)}${randomBytes(2).toString("hex")}`, to, from: clean(from, 60) || "cli", text, at: new Date(now).toISOString(), until: new Date(now + hours * 3_600_000).toISOString(), seen: [] };
  store.setMeta(PREFIX + m.id, JSON.stringify(m));
  return m;
}

/** How many unread messages wait for this chat. A count only. */
export const countMessages = (store: Store, chat: string, now = Date.now()): number => live(store, now).filter((m) => forChat(m, chat) && !m.seen.includes(chat)).length;

/** The unread messages for this chat, marked read for it (an app-wide message stays for the app's other windows). */
export function readMessages(store: Store, chat: string, now = Date.now()): Array<Pick<DirectedMessage, "id" | "from" | "text" | "at" | "until">> {
  const mine = live(store, now).filter((m) => forChat(m, chat) && !m.seen.includes(chat));
  for (const m of mine) store.setMeta(PREFIX + m.id, JSON.stringify({ ...m, seen: [...m.seen, chat] }));
  return mine.sort((a, b) => a.at.localeCompare(b.at)).map(({ id, from, text, at, until }) => ({ id, from, text, at, until }));
}
