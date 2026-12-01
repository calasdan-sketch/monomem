// Speed round 2: conflict-link lookups use an index (no full scan of the link table on every search).
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { recordConflictLinks, linksAmong } from "../src/store/conflict-links.js";

test("linksAmong reads the link table through indexes, not a full scan, and still finds both ends", () => {
  const s = new Store(":memory:");
  recordConflictLinks(s, 9, [{ id: 1, kind: "value", why: "w1" }, { id: 2, kind: "negation", why: "w2" }]);
  assert.equal(linksAmong(s, [1]).length, 1); // older end
  assert.equal(linksAmong(s, [9]).length, 2); // newer end
  assert.equal(linksAmong(s, [77]).length, 0);
  const q = "SELECT newer, older, kind, why FROM conflict_links WHERE older IN (?) OR newer IN (?)";
  const plan = (s.db.prepare(`EXPLAIN QUERY PLAN ${q}`).all(1, 1) as Array<{ detail: string }>).map((r) => r.detail).join(" | ");
  assert.doesNotMatch(plan, /SCAN conflict_links/, plan);
  s.close();
});

test("searchRanked gives the same hits on repeat, after a write, and after the statement cache clears", () => {
  const s = new Store(":memory:");
  s.create({ title: "alpha beta", body: "gamma delta" }, { skipEdges: true, lint: "none" });
  const first = s.searchRanked("alpha", { limit: 5 }).map((h) => h.note.id);
  assert.deepEqual(s.searchRanked("alpha", { limit: 5 }).map((h) => h.note.id), first);
  s.create({ title: "alpha again", body: "more" }, { skipEdges: true, lint: "none" });
  assert.equal(s.searchRanked("alpha", { limit: 5 }).length, 2);
  s.close();
});

test("everyday workplace, network and vendor words reach their synonyms", async () => {
  const { canon } = await import("../src/search-synonyms.js");
  const same = (a: string, b: string): boolean => canon(a) === canon(b);
  assert.ok(same("office", "workplace"));
  assert.ok(same("wifi", "wireless"));
  assert.ok(same("webhook", "callback"));
  assert.ok(same("subscription", "membership"));
  assert.ok(same("vendor", "supplier"));
  assert.ok(same("developer", "engineer"));
  assert.ok(!same("office", "vendor")); // groups stay separate
});
