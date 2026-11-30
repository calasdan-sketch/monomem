// Tier 2 item 11: read tools accept q / search / ns and say so; write tools are never aliased.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { applyReadAliases } from "../src/mcp/call-guard.js";
import { openChat } from "./chat-helpers.js";

test("applyReadAliases: renames only on read tools, only when the real name is absent", () => {
  const keys = new Set(["query", "namespace", "limit"]);
  assert.deepEqual(applyReadAliases("memory_search", { q: "x" }, keys), { args: { query: "x" }, used: ["q -> query"] });
  assert.deepEqual(applyReadAliases("memory_search", { q: "x", query: "y" }, keys).used, []);
  assert.deepEqual(applyReadAliases("memory_save", { q: "x" }, keys).used, [], "writes are never aliased");
  assert.deepEqual(applyReadAliases("memory_search", { ns: "w" }, new Set(["query"])).used, [], "no namespace argument on a pinned server: not renamed");
});

test("over MCP: memory_search with q works and names what it used; a save with 'content' still refuses", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  await a.call("memory_save", { title: "Deploy target", body: "Render" });
  const r = await a.call("memory_search", { q: "deploy" });
  assert.equal(r.alias_used, "accepted q -> query; use the second name next time");
  assert.match(JSON.stringify(r), /Deploy target/);
  const w = await a.raw("memory_save", { content: "something" });
  assert.equal(w.isError, true);
  await a.close(); store.close();
});
