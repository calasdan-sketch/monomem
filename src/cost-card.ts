// `monomem report --cost`: an estimate of the tokens session-start recall put in prompts over the access-log window (30 days by default).
// Counts only, from the receipts the session-start hook already writes (memory_receipts) and the read access log. No note text.
import type { Store } from "./store.js";
import { accessLogDays } from "./store.js";

export type CostCard =
  | { state: "unknown"; reason: string }
  | { state: "empty"; window_days: number }
  | { state: "ok"; window_days: number; sessions: number; notes_served: number; distinct_notes_served: number; tokens_served: number; agent_reads: number };

const DAY = 86_400_000;

export function costCard(store: Store, now = Date.now()): CostCard {
  const days = accessLogDays();
  if (days === 0) return { state: "unknown", reason: "the access log is off (MONOMEM_ACCESS_LOG_DAYS=0), so receipts are not kept" };
  const db = store.captureDb();
  const since = new Date(now - days * DAY).toISOString();
  const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_receipts'").get();
  const r = has
    ? (db.prepare("SELECT COUNT(DISTINCT session_id) AS s, COUNT(*) AS n, COUNT(DISTINCT note_id) AS d, COALESCE(SUM(tokens), 0) AS t FROM memory_receipts WHERE at >= ?").get(since) as { s: number; n: number; d: number; t: number })
    : { s: 0, n: 0, d: 0, t: 0 };
  if (!Number(r.n)) return { state: "empty", window_days: days };
  const reads = db.prepare("SELECT COUNT(*) AS c FROM access_log WHERE at >= ? AND tool NOT LIKE 'hook:%' AND writer <> 'cli'").get(since) as { c: number };
  return { state: "ok", window_days: days, sessions: Number(r.s), notes_served: Number(r.n), distinct_notes_served: Number(r.d), tokens_served: Number(r.t), agent_reads: Number(reads.c) };
}

export function renderCostCard(c: CostCard): string {
  if (c.state === "unknown") return `Token cost: cannot tell: ${c.reason}.`;
  if (c.state === "empty") return `Token cost (last ${c.window_days} days): no session start showed notes in this window, so there is nothing to count.`;
  return [
    `Token cost, last ${c.window_days} days (estimate, about 4 characters a token):`,
    `  session start put about ${c.tokens_served} tokens in prompts: ${c.notes_served} notes shown (${c.distinct_notes_served} different) across ${c.sessions} sessions.`,
    `  agents also made ${c.agent_reads} memory read calls in the same window (each reply adds tokens that are not counted here).`,
    "This is an estimate of tokens Monomem put in prompts. It does not measure answer quality or money saved.",
  ].join("\n");
}
