// Tier 2 item 10: append and exact find-and-replace on memory_save, checked against the revision they were computed from.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { partialBody } from "../src/partial-edit.js";
import { openChat } from "./chat-helpers.js";

test("partialBody: append, one exact replacement, and every refusal says nothing was changed", () => {
  assert.deepEqual(partialBody("a\nb", undefined, "c", undefined, undefined), { body: "a\nb\nc" });
  assert.deepEqual(partialBody("", undefined, "c", undefined, undefined), { body: "c" });
  assert.deepEqual(partialBody("port 80 and 8080", undefined, undefined, "port 80 ", "port 443 "), { body: "port 443 and 8080" });
  assert.deepEqual(partialBody("keep me drop", undefined, undefined, " drop", ""), { body: "keep me" });
  for (const bad of [
    partialBody("x", "whole", "c", undefined, undefined),
    partialBody("x", undefined, "c", "x", "y"),
    partialBody("x", undefined, "  ", undefined, undefined),
    partialBody("x", undefined, undefined, "x", undefined),
    partialBody("x", undefined, undefined, "", "y"),
    partialBody("abc", undefined, undefined, "zzz", "y"),
    partialBody("aa aa", undefined, undefined, "aa", "y"),
  ]) assert.ok("error" in bad && /Nothing was changed/.test(bad.error), JSON.stringify(bad));
  assert.match((partialBody("aa aa", undefined, undefined, "aa", "y") as { error: string }).error, /appears 2 times/);
});

test("over MCP: append and replace change only that part, keep history, and refuse a create", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const id = (await a.call("memory_save", { title: "Servers", body: "web: port 80\ndb: port 5432" })).note.id as number;
  assert.ok((await a.call("memory_save", { id, append: "cache: port 6379" })).note);
  assert.equal(store.read(id)!.body, "web: port 80\ndb: port 5432\ncache: port 6379");
  assert.ok((await a.call("memory_save", { id, old_text: "web: port 80", new_text: "web: port 443" })).note);
  assert.equal(store.read(id)!.body, "web: port 443\ndb: port 5432\ncache: port 6379");
  assert.equal(store.historyOf(id).length >= 2, true, "each partial edit is a history version");
  const miss = await a.raw("memory_save", { id, old_text: "nowhere", new_text: "x" });
  assert.equal(miss.isError, true);
  assert.match(miss.content[0].text, /not found/);
  const both = await a.raw("memory_save", { id, body: "whole", append: "x" });
  assert.equal(both.isError, true);
  const create = await a.raw("memory_save", { title: "New", append: "x" });
  assert.equal(create.isError, true);
  assert.match(create.content[0].text, /pass its id/);
  assert.equal(store.read(id)!.body, "web: port 443\ndb: port 5432\ncache: port 6379", "refusals changed nothing");
  await a.close(); store.close();
});

test("a partial edit never overwrites a change made in between: the stale diff comes back", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const id = (await a.call("memory_save", { title: "Servers", body: "web: port 80" })).note.id as number;
  const note = store.read(id)!;
  // another writer changes the note after this edit was read but before it is applied (simulated with an explicit old if_rev)
  store.update(id, { body: "web: port 8080" });
  const stale = await a.raw("memory_save", { id, append: "x", if_rev: note.rev });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /stale write/);
  assert.equal(store.read(id)!.body, "web: port 8080");
  await a.close(); store.close();
});
