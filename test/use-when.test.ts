// Tier 2 item 9: memory_search and memory_save open with "Use when ..." phrases a model can match against what the user said.
// This pins the wording and its length. It does NOT measure how often a model calls the tools: that needs a scripted model run.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { openChat } from "./chat-helpers.js";

test("memory_search and memory_save open with a short 'Use when' sentence", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const { tools } = await a.client.listTools();
  const desc = (n: string): string => tools.find((t) => t.name === n)!.description ?? "";
  for (const n of ["memory_search", "memory_save"]) {
    const first = desc(n).split(/(?<=\.)\s/)[0];
    assert.match(first, /^Use when /, n);
    assert.ok(first.split(/\s+/).length <= 30, `${n}: the opening sentence is ${first.split(/\s+/).length} words`);
  }
  assert.match(desc("memory_search"), /what we decided or did before/);
  assert.match(desc("memory_save"), /remember, note, always or never/);
  assert.match(desc("memory_save"), /memory_catch_up/, "still points at the next tool");
  await a.close(); store.close();
});
