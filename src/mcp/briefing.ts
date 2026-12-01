// The MCP `instructions` for a local (stdio) window: the fixed text, three lines about sharing memory with other chats,
// and one sentence of COUNTS about the last 24 hours. The model reads this before the user's first message, in clients that
// ignore start-up hooks (Cursor, Codex, Claude Desktop), so it holds counts only: never a note's title or body (a hostile
// note must not be able to put words into this high-trust channel). Not used over HTTP: there the text stays the same for
// every connection.
import type { Store } from "../store.js";
import { heldCount } from "../store/chat-feed.js";

const SHARING = [
  "Other chats (other windows and apps) share this memory. When a reply ends with an \"Inbox:\" line, call memory_catch_up to read what changed.",
  "Before a long edit to a note, memory_read it again: another chat may have changed it, and an out-of-date edit is refused with a diff.",
];

export function buildInstructions(base: string, store: Store, local: boolean, namespaces: string[] | undefined, now = Date.now(), counts = true): string {
  if (!local) return base;
  const lines = [base, ...SHARING];
  if (!counts) return lines.join("\n"); // a window with a sensitivity ceiling: the counts would include notes it may not see
  try {
    const page = store.changes({ since: new Date(now - 24 * 3_600_000).toISOString(), namespaces, limit: 1 });
    const total = page.counts.total;
    const held = heldCount(store, namespaces);
    if (total || held) {
      const parts: string[] = [];
      if (total) parts.push(`${total} ${total === 1 ? "change" : "changes"} in the last 24 hours`);
      if (held) parts.push(`${held} ${held === 1 ? "write" : "writes"} held for a person to review`);
      lines.push(`Memory right now: ${parts.join(", ")}. Call memory_catch_up first.`);
    }
  } catch {
    /* a briefing never stops a server from starting */
  }
  return lines.join("\n");
}
