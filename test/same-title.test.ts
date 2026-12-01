// Multi-chat 8: two chats saving a note with the same title are told about each other (ids and labels only).
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { openChat } from "./chat-helpers.js";

test("a second chat saving the same title is told which note and which chat; nothing is changed or merged", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const b = await openChat(store, "cursor@bbbb");
  const first = await a.call("memory_save", { title: "Deploy target", body: "Render, never Fly.io" });
  assert.equal(first.same_title_as, undefined);
  const second = await b.call("memory_save", { title: "  deploy   TARGET ", body: "Deploy to Fly.io" });
  assert.deepEqual({ id: second.same_title_as.id, by: second.same_title_as.by }, { id: first.note.id, by: "claude-code@aaaa" });
  assert.match(second.same_title_as.hint, /another chat already saved a note with this title/);
  assert.equal(store.countAll(), 2, "both notes are kept");
  await a.close(); await b.close(); store.close();
});

test("the same chat, a different title, or an archived earlier note: no nudge", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const b = await openChat(store, "cursor@bbbb");
  const first = await a.call("memory_save", { title: "Deploy target", body: "Render one" });
  assert.equal((await a.call("memory_save", { title: "Deploy target", body: "Render two, different words entirely" })).same_title_as, undefined, "own earlier note");
  assert.equal((await b.call("memory_save", { title: "Database", body: "Postgres" })).same_title_as, undefined, "different title");
  await a.call("memory_archive", { id: first.note.id });
  const other = (await a.call("memory_save", { title: "Staging host", body: "x1" })).note.id;
  await a.call("memory_archive", { id: other });
  assert.equal((await b.call("memory_save", { title: "Staging host", body: "x2 later" })).same_title_as, undefined, "archived note");
  await a.close(); await b.close(); store.close();
});
