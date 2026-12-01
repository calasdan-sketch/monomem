// 1.10.0 idea 14: MONOMEM_MODE=read on a local (stdio) window shows no write tool, refuses a forced write call, and sends fewer tool characters.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/store.js";
import { createMcpServer } from "../src/mcp-server-core.js";

async function open(store: Store, mode: string | undefined) {
  const prior = process.env.MONOMEM_MODE;
  const priorTools = process.env.MONOMEM_TOOLS;
  delete process.env.MONOMEM_TOOLS; // the suite default is the 1.5 names; this test is about the 1.6 surface
  if (mode === undefined) delete process.env.MONOMEM_MODE;
  else process.env.MONOMEM_MODE = mode;
  try {
    const server = createMcpServer(store, "admin", {}, { local: true });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1.0.0" });
    await Promise.all([client.connect(ct), server.connect(st)]);
    return client;
  } finally {
    if (prior === undefined) delete process.env.MONOMEM_MODE;
    else process.env.MONOMEM_MODE = prior;
    if (priorTools !== undefined) process.env.MONOMEM_TOOLS = priorTools;
  }
}

test("read mode: no write tools listed, a forced write is refused and writes nothing, fewer tool characters, read tools work", async () => {
  const store = new Store(":memory:");
  store.create({ title: "Seed", body: "a seeded note about walruses" });
  const normal = await open(store, undefined);
  const ro = await open(store, "read");
  try {
    const names = (await ro.listTools()).tools.map((t) => t.name);
    assert.deepEqual(names, ["memory_search", "memory_read", "memory_list"]);
    for (const w of ["memory_save", "memory_replace", "memory_archive", "memory_catch_up"]) assert.ok(!names.includes(w), w);
    const rChars = JSON.stringify((await ro.listTools()).tools).length;
    const nChars = JSON.stringify((await normal.listTools()).tools).length;
    assert.ok(rChars < nChars, `${rChars} < ${nChars}`);
    const before = store.list({}).total;
    for (const name of ["memory_save", "state_write"]) {
      const r = (await ro.callTool({ name, arguments: { title: "x", body: "y" } }).catch((e: unknown) => ({ isError: true, content: [{ text: String(e) }] }))) as { isError?: boolean };
      assert.equal(r.isError, true, name);
    }
    assert.equal(store.list({}).total, before, "nothing was written");
    const found = await ro.callTool({ name: "memory_search", arguments: { query: "walruses" } });
    assert.match(JSON.stringify(found), /Seed/);
    assert.doesNotMatch(ro.getInstructions() ?? "", /Save to Monomem/);
    assert.match(ro.getInstructions() ?? "", /read-only/i);
    assert.ok((await normal.listTools()).tools.some((t) => t.name === "memory_save"), "a normal window still writes");
  } finally {
    await ro.close();
    await normal.close();
    store.close();
  }
});
