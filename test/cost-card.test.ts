// 1.10.0 idea 21: `monomem report --cost`: an estimate of the tokens session-start recall put in prompts. Counts only; no note text.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { receiptAdd } from "../src/receipts.js";
import { costCard, renderCostCard } from "../src/cost-card.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");

test("cost card: totals equal what the receipts recorded, labelled an estimate, with no note text", () => {
  const store = new Store(":memory:");
  const secret = "SECRET-TITLE-XYZ";
  const n1 = store.create({ title: secret, body: "x" });
  receiptAdd(store, { sessionId: "s1", namespace: "default", client: "c", shown: [{ id: n1.id, why: "w", tokens: 100 }, { id: n1.id + 1, why: "w", tokens: 50 }] }, NOW - 86_400_000);
  receiptAdd(store, { sessionId: "s2", namespace: "default", client: "c", shown: [{ id: n1.id, why: "w", tokens: 30 }] }, NOW - 2 * 86_400_000);
  receiptAdd(store, { sessionId: "old", namespace: "default", client: "c", shown: [{ id: n1.id, why: "w", tokens: 999 }] }, NOW - 40 * 86_400_000);
  store.captureDb().prepare("INSERT INTO access_log (at, writer, tool, results) VALUES (?, 'stdio:cursor', 'state_search', 3)").run(new Date(NOW - 3600_000).toISOString());
  store.captureDb().prepare("INSERT INTO access_log (at, writer, tool, results) VALUES (?, 'cli', 'state_search', 3)").run(new Date(NOW - 3600_000).toISOString());
  const c = costCard(store, NOW);
  assert.equal(c.state, "ok");
  if (c.state !== "ok") return;
  assert.equal(c.sessions, 2, "the 40-day-old receipt is outside the 30-day window");
  assert.equal(c.tokens_served, 180);
  assert.equal(c.notes_served, 3);
  assert.equal(c.distinct_notes_served, 2);
  assert.equal(c.agent_reads, 1, "the owner's CLI reads are not agent reads");
  const text = renderCostCard(c);
  assert.match(text, /estimate/i);
  assert.match(text, /180/);
  assert.doesNotMatch(text, new RegExp(secret));
  assert.match(text, /does not measure answer quality or money/);
  store.close();
});

test("cost card: access log off prints 'cannot tell' and why", () => {
  const store = new Store(":memory:");
  const prior = process.env.MONOMEM_ACCESS_LOG_DAYS;
  process.env.MONOMEM_ACCESS_LOG_DAYS = "0";
  try {
    const c = costCard(store, NOW);
    assert.equal(c.state, "unknown");
    assert.match(renderCostCard(c), /cannot tell.*MONOMEM_ACCESS_LOG_DAYS=0/);
  } finally {
    if (prior === undefined) delete process.env.MONOMEM_ACCESS_LOG_DAYS;
    else process.env.MONOMEM_ACCESS_LOG_DAYS = prior;
    store.close();
  }
});

test("cost card: no receipts says so instead of printing zeros as a result", () => {
  const store = new Store(":memory:");
  const c = costCard(store, NOW);
  assert.equal(c.state, "empty");
  assert.match(renderCostCard(c), /no session start/i);
  store.close();
});
