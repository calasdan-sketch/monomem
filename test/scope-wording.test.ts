// Honest wording: on an unscoped connection, omitting `namespace` on search, list and catch_up reads ALL projects (only
// save uses "default"). The tool text must say what the code does.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/store.js";
import { createMcpServer } from "../src/mcp-server-core.js";

test("namespace text matches what an unscoped connection does", async () => {
  const store = new Store(":memory:");
  store.create({ namespace: "projA", title: "t", body: "alpha" });
  store.create({ namespace: "projB", title: "t", body: "alpha" });
  const prior = process.env.MONOMEM_TOOLS;
  delete process.env.MONOMEM_TOOLS; // setup-env forces the legacy list; this test reads the 1.6 tools
  const server = createMcpServer(store, "admin", {});
  if (prior !== undefined) process.env.MONOMEM_TOOLS = prior;
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1.0.0" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  const { tools } = await client.listTools();
  const ns = (n: string) => (tools.find((t) => t.name === n)!.inputSchema as any).properties.namespace.description as string;
  const r: any = await client.callTool({ name: "memory_search", arguments: { query: "alpha" } });
  assert.equal((JSON.parse(r.content[0].text.slice(r.content[0].text.indexOf("{"))).results as unknown[]).length, 2, "no namespace reads both projects");
  for (const n of ["memory_search", "memory_list", "memory_catch_up"]) {
    assert.doesNotMatch(ns(n), /Default: default/, `${n} text must not promise the default project`);
    assert.match(ns(n), /all projects/i, n);
  }
  assert.match(ns("memory_save"), /Default: default/); // a save with no namespace does go to "default"
  await client.close();
  store.close();
});
