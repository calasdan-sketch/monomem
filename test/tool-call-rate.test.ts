// Call-rate harness for the default tools' descriptions (stub chooser, not a real model: see test/tool-selection-harness.ts).
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp-server-core.js";
import { Store } from "../src/store.js";
import { DEFAULT_TOOLS } from "../src/mcp/tool-names.js";
import { PROMPTS, chooseTool, scoreTools, type ToolDoc } from "./tool-selection-harness.js";

async function shippedTools(): Promise<ToolDoc[]> {
  const store = new Store(":memory:");
  const server = createMcpServer(store, "admin", { tools: DEFAULT_TOOLS }, { local: true });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "harness", version: "1" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  const { tools } = await client.listTools();
  await client.close();
  store.close();
  return tools.map((t) => ({ name: t.name, description: t.description ?? "" }));
}

// The floor is set from the first honest run (see docs/tool-call-rate.md for the misses). Raise it when the wording improves.
const FLOOR = 0.75;

test("the stub picks the expected tool, or none, for realistic prompts with the shipped descriptions", async () => {
  const tools = await shippedTools();
  assert.equal(tools.length, 7);
  const s = scoreTools(tools);
  assert.ok(s.rate >= FLOOR, `stub chose right for ${s.correct}/${s.total} (${(s.rate * 100).toFixed(0)}%); misses: ${JSON.stringify(s.misses)}`);
  for (const name of ["memory_save", "memory_search", "memory_catch_up"]) {
    const mine = PROMPTS.filter((p) => p.expect === name);
    const hit = mine.filter((p) => chooseTool(tools, p.text) === name).length;
    assert.ok(hit / mine.length >= 0.4, `${name}: ${hit}/${mine.length}`);
  }
});

test("the harness can tell: with the descriptions cut down to the tool names, the stub does clearly worse", async () => {
  const tools = await shippedTools();
  const full = scoreTools(tools);
  const bare = scoreTools(tools.map((t) => ({ name: t.name, description: "" })));
  assert.ok(bare.rate < full.rate - 0.25, `names only ${(bare.rate * 100).toFixed(0)}% vs full ${(full.rate * 100).toFixed(0)}%`);
});

test("a prompt that needs no memory tool is left alone", async () => {
  const tools = await shippedTools();
  assert.equal(chooseTool(tools, "Write a haiku about autumn"), null);
});
