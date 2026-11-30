// The inbox line: one short sentence added to a tool reply when other chats changed memory (or a write is held for a person)
// since this chat last caught up. It works in every MCP client (no push needed) and costs one cheap query per reply.
//
// Safety: the line is server-written fixed text built from COUNTS and chat/writer LABELS only. It never contains a note's
// title or body, so a hostile note cannot put words in front of the model through it (test/inbox-line.test.ts proves it).
// Labels are claims (a window picks its own app name); they are printable-cleaned and at most 3 are named.
import type { Store } from "../store.js";
import { heldCount } from "../store/chat-feed.js";
import { printable } from "../security.js";

export interface InboxState {
  /** Changes at or before this seq are already seen (set by catch_up / memory_since). Undefined: use `sinceIso`. */
  fromSeq: number | undefined;
  sinceIso: string;
  lastSeq: number;
  lastHeld: number;
  shownTotal: number;
  shownHeld: number;
}

const FIRST_WINDOW_MS = 24 * 3_600_000; // the same window catch_up uses for a chat that has never looked
const MAX_NAMED = 3;

export const newInboxState = (now = Date.now()): InboxState => ({ fromSeq: undefined, sinceIso: new Date(now - FIRST_WINDOW_MS).toISOString(), lastSeq: -1, lastHeld: -1, shownTotal: 0, shownHeld: 0 });

/** The chat has just read the feed: everything up to now is seen. */
export function markCaughtUp(st: InboxState, store: Store, now = Date.now()): void {
  st.fromSeq = store.maxChangeSeq();
  st.sinceIso = new Date(now).toISOString();
  st.lastSeq = st.fromSeq;
  st.shownTotal = 0;
  st.shownHeld = Math.max(0, st.lastHeld);
}

/** The line to add to this reply, or null (nothing new, or nothing grew since the last line). Never throws. */
export function inboxLine(st: InboxState, store: Store, chat: string, namespaces: string[] | undefined, catchUpTool: string): string | null {
  try {
    const seq = store.maxChangeSeq();
    const held = heldCount(store, namespaces);
    if (seq === st.lastSeq && held === st.lastHeld) return null; // nothing moved since the last look
    st.lastSeq = seq;
    st.lastHeld = held;
    const page = store.changes({ since: st.sinceIso, ...(st.fromSeq !== undefined ? { fromSeq: st.fromSeq } : {}), namespaces, excludeSource: chat, limit: 50 });
    const total = page.counts.total;
    const grew = total > st.shownTotal || held > st.shownHeld;
    st.shownTotal = total;
    st.shownHeld = held;
    if (!grew || (total === 0 && held === 0)) return null;
    const who = [...new Set(page.changes.map((c) => c.actor || c.written_by).filter(Boolean))];
    const named = who.slice(0, MAX_NAMED).map((w) => printable(w, 40)).join(", ") + (who.length > MAX_NAMED ? ` and ${who.length - MAX_NAMED} more` : "");
    const parts: string[] = [];
    if (total) parts.push(`${total} ${total === 1 ? "change" : "changes"} by other chats${named ? ` (${named})` : ""}`);
    if (held) parts.push(`${held} ${held === 1 ? "write" : "writes"} held for a person to review`);
    return `Inbox: ${parts.join("; ")}. ${total ? `Call ${catchUpTool} to read ${total === 1 ? "it" : "them"}.` : "Nothing for you to do."}`;
  } catch {
    return null; // an inbox line never breaks a tool reply
  }
}
