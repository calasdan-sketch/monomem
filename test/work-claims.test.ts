// Multi-chat 6: soft work claims. Advisory, renewable, expiring; the claim text never reaches the inbox line or the instructions.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { activeClaims, claimWork, releaseWork } from "../src/work-claims.js";
import { openChat } from "./chat-helpers.js";

test("a claim is taken, renewed by its holder, refused to others with who and until when, and expires by itself", () => {
  const store = new Store(":memory:");
  const t0 = Date.parse("2026-11-30T12:00:00Z");
  const first = claimWork(store, "claude-code@aaaa", "src/auth.ts", 30, t0);
  assert.equal(first.claimed, true);
  const other = claimWork(store, "cursor@bbbb", " SRC/auth.ts ", undefined, t0 + 60_000);
  assert.deepEqual(other.claimed === false && { by: other.held_by, until: other.until }, { by: "claude-code@aaaa", until: new Date(t0 + 30 * 60_000).toISOString() });
  assert.equal(claimWork(store, "cursor@bbbb", "src/other.ts", undefined, t0).claimed, true, "another file is free");
  const renewed = claimWork(store, "claude-code@aaaa", "src/auth.ts", 60, t0 + 120_000);
  assert.ok(renewed.claimed && renewed.renewed);
  assert.deepEqual(releaseWork(store, "claude-code@aaaa", "src/other.ts", t0 + 130_000), { released: false }, "only the holder can release");
  assert.deepEqual(releaseWork(store, "cursor@bbbb", "src/other.ts", t0 + 130_000), { released: true });
  assert.equal(claimWork(store, "cursor@bbbb", "src/auth.ts", undefined, t0 + 31 * 60_000).claimed, false, "the renewal holds past the first expiry");
  assert.equal(claimWork(store, "cursor@bbbb", "src/auth.ts", undefined, t0 + 3 * 3_600_000).claimed, true, "after expiry it is free");
  assert.equal(activeClaims(store, t0 + 4 * 3_600_000).length, 0);
  store.close();
});

test("over MCP: claim, a refusal for the other window, the list in catch_up; the text stays out of the inbox line", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const b = await openChat(store, "cursor@bbbb");
  const ok = await a.call("memory_catch_up", { action: "claim", what: "src/auth.ts", minutes: 20 });
  assert.equal(ok.claimed, true);
  assert.match(ok.advisory, /does not stop anyone/);
  const no = await b.call("memory_catch_up", { action: "claim", what: "src/auth.ts" });
  assert.equal(no.claimed, false);
  assert.equal(no.held_by, "claude-code@aaaa");
  const seen = await b.call("memory_catch_up", {});
  assert.deepEqual(seen.claims.map((c: any) => [c.what, c.by, !!c.mine]), [["src/auth.ts", "claude-code@aaaa", false]]);
  const lines = (await b.raw("memory_search", { query: "anything" })).content.map((c: any) => c.text as string).join("\n");
  assert.doesNotMatch(lines, /src\/auth\.ts/);
  assert.equal((await a.call("memory_catch_up", { action: "release", what: "src/auth.ts" })).released, true);
  assert.equal((await b.call("memory_catch_up", {})).claims, undefined);
  const bad = await a.raw("memory_catch_up", { action: "claim" });
  assert.equal(bad.isError, true);
  await a.close(); await b.close(); store.close();
});

test("per-writer and per-namespace caps: ten labels of one app cannot hold more than 10, one project not more than 25", () => {
  const store = new Store(":memory:");
  const t0 = Date.parse("2026-11-30T12:00:00Z");
  let n = 0;
  for (let label = 0; label < 3; label++) {
    for (let i = 0; i < 5; i++) {
      const r = n < 10 ? claimWork(store, `rogue@${label}`, `f${n}`, 30, t0) : null;
      if (r) { assert.equal(r.claimed, true); n++; }
    }
  }
  assert.throws(() => claimWork(store, "rogue@9", "one-more", 30, t0), /rogue.*10 claims/);
  assert.equal(claimWork(store, "cursor@1", "other", 30, t0).claimed, true, "another app is not blocked");
  const s2 = new Store(":memory:");
  for (let i = 0; i < 25; i++) claimWork(s2, `app${i}@x`, `g${i}`, 30, t0, "proj");
  assert.throws(() => claimWork(s2, "late@x", "g-late", 30, t0, "proj"), /project already has 25/);
  assert.equal(claimWork(s2, "late@x", "g-late", 30, t0, "other-proj").claimed, true);
  store.close(); s2.close();
});
