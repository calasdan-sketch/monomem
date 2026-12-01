// Multi-chat 1: two windows of the SAME app are two chats: each has its own "last looked" marker, and a change records
// which window made it. The chat label is a claim, not a login.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { chatLabel, newChatId } from "../src/chat.js";
import { openChat } from "./chat-helpers.js";

test("chatLabel: app name plus 6 hex digits, usable as a feed consumer name", () => {
  assert.match(chatLabel("stdio:claude-code"), /^claude-code@[0-9a-f]{6}$/);
  assert.match(chatLabel("stdio"), /^stdio@[0-9a-f]{6}$/);
  assert.equal(chatLabel("stdio:cursor", "ab12"), "cursor@ab12");
  assert.match(newChatId(), /^[0-9a-f]{6}$/);
});

test("two windows of one app keep separate catch_up markers", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const b = await openChat(store, "claude-code@bbbb");
  await a.call("memory_save", { title: "Deploy target", body: "Render, never Fly.io" });
  const first = await b.call("memory_catch_up", {});
  assert.equal(first.changes.counts.total, 1, "window B sees window A's note");
  const again = await b.call("memory_catch_up", {});
  assert.equal(again.changes.counts.total, 0, "B's marker moved");
  const a1 = await a.call("memory_catch_up", { action: "changes", since: "last" });
  assert.equal(a1.consumer, "claude-code@aaaa", "A's marker is its own, not shared with B");
  await b.call("memory_save", { title: "Db choice", body: "Postgres 16" });
  const a2 = await a.call("memory_catch_up", {});
  assert.equal(a2.changes.counts.total, 1, "A sees B's later note; B's two catch_up calls did not move A's marker");
  assert.match(JSON.stringify(a2.changes), /Db choice/);
  await a.close(); await b.close(); store.close();
});

test("each change records the chat that made it, and exclude_self hides one's own chat only", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const b = await openChat(store, "claude-code@bbbb");
  await a.call("memory_save", { title: "From A", body: "written by window A" });
  const actors = (store.captureDb().prepare("SELECT actor FROM change_log").all() as Array<{ actor: string }>).map((r) => r.actor);
  assert.deepEqual(actors, ["claude-code@aaaa"]);
  const mine = await a.call("memory_catch_up", { action: "changes", since: "24h", exclude_self: true, consumer: "claude-code@aaaa" });
  assert.equal(mine.counts.total, 0, "A does not see its own write");
  const theirs = await b.call("memory_catch_up", { action: "changes", since: "24h", exclude_self: true });
  assert.equal(theirs.counts.total, 1, "B (another window of the same app) does see it");
  await a.close(); await b.close(); store.close();
});

test("a connection with no chat label keeps the old per-app marker", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, undefined);
  await a.call("memory_save", { title: "x note", body: "plain" });
  const r = await a.call("memory_catch_up", { action: "changes", since: "last" });
  assert.equal(r.consumer, "stdio_app");
  await a.close(); store.close();
});

test("memory_catch_up whoami names this chat and the other chats that wrote lately (labels and counts)", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const b = await openChat(store, "cursor@bbbb");
  await b.call("memory_save", { title: "From cursor", body: "text" });
  const me = await a.call("memory_catch_up", { action: "whoami" });
  assert.equal(me.chat, "claude-code@aaaa");
  assert.deepEqual(me.others_last_24h.map((o: any) => [o.chat, o.changes]), [["cursor@bbbb", 1]]);
  assert.match(me.note, /claim/);
  assert.doesNotMatch(JSON.stringify(me), /From cursor/);
  await a.close(); await b.close(); store.close();
});
