// Multi-chat 2: a window that edits a note without if_rev, after another chat changed it, is refused with the diff.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { openChat } from "./chat-helpers.js";

async function setup() {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const b = await openChat(store, "claude-code@bbbb");
  const made = await a.call("memory_save", { title: "Deploy target", body: "Render" });
  const id = made.note.id as number;
  await b.call("memory_read", { id });
  return { store, a, b, id };
}

test("a sibling window's blind overwrite is refused with a diff, and nothing changes", async () => {
  const { store, a, b, id } = await setup();
  const ok = await a.call("memory_save", { id, body: "Fly.io" });
  assert.ok(ok.note, JSON.stringify(ok));
  const refused = await b.raw("memory_save", { id, body: "Hetzner" });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /stale write/);
  assert.match(refused.content[0].text, /Monomem checked the revision you were last shown/);
  assert.equal(store.read(id)!.body, "Fly.io");
  await a.close(); await b.close(); store.close();
});

test("after reading again the edit goes through, and a window's own edits are never refused", async () => {
  const { store, a, b, id } = await setup();
  await a.call("memory_save", { id, body: "Fly.io" });
  await b.call("memory_read", { id });
  assert.ok((await b.call("memory_save", { id, body: "Hetzner" })).note);
  assert.ok((await b.call("memory_save", { id, body: "Hetzner 2" })).note, "own second edit");
  assert.ok((await b.call("memory_save", { id, body: "Hetzner 3" })).note, "and a third");
  await a.close(); await b.close(); store.close();
});

test("a note this window was never shown can still be edited (the old overwrite notice applies)", async () => {
  const { store, a, id } = await setup();
  const c = await openChat(store, "claude-code@cccc");
  const r = await c.call("memory_save", { id, body: "from a window that never read it" });
  assert.ok(r.note, JSON.stringify(r));
  await a.close(); await c.close(); store.close();
});

test("with no chat label (HTTP, old clients) nothing is checked automatically", async () => {
  const store = new Store(":memory:");
  const a = await openChat(store, "claude-code@aaaa");
  const x = await openChat(store, undefined);
  const id = (await a.call("memory_save", { title: "Plain note", body: "one" })).note.id as number;
  await x.call("memory_read", { id });
  await a.call("memory_save", { id, body: "two" });
  assert.ok((await x.call("memory_save", { id, body: "three" })).note);
  await a.close(); await x.close(); store.close();
});
