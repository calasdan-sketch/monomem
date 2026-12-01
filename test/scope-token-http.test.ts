// Scope probe over real MCP-over-HTTP: a token pinned to project A must not read project B by id, by search with no
// namespace, by a namespace hint, or by list. Local stdio without a pin is unscoped by design (docs/configuration.md).
import "./setup-env.js";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Store } from "../src/store.js";
import { createMcpHttpServer } from "../src/mcp-http.js";

const TOK_A = "tok-pinned-a", TOK_OP = "tok-operator";
const text = (r: any): string => String(r.content?.[0]?.text ?? "");

describe("MCP over HTTP: a token pinned to project A", () => {
  let store: Store, server: ReturnType<typeof createMcpHttpServer>, url: URL, idA: number, idB: number;
  const open = async (token: string) => {
    const c = new Client({ name: "t", version: "1" });
    await c.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    return c;
  };
  before(async () => {
    store = new Store(":memory:");
    idA = store.create({ namespace: "projA", title: "deploy a", body: "deploy A-SECRET" }).id;
    idB = store.create({ namespace: "projB", title: "deploy b", body: "deploy B-SECRET" }).id;
    server = createMcpHttpServer(store, [
      { token: TOK_A, scope: "write", label: "app-a", namespace: "projA" },
      { token: TOK_OP, scope: "admin", label: "operator" },
    ]);
    await new Promise<void>((r) => server.listen(0, r));
    url = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`);
  });
  after(async () => { await new Promise<void>((r) => server.close(() => r())); store.close(); });

  test("search without namespace returns only A", async () => {
    const c = await open(TOK_A);
    const t = text(await c.callTool({ name: "memory_search", arguments: { query: "deploy" } }));
    assert.match(t, /A-SECRET/); assert.doesNotMatch(t, /B-SECRET/);
    await c.close();
  });
  test("search with a namespace hint naming B returns no B notes", async () => {
    const c = await open(TOK_A);
    const t = text(await c.callTool({ name: "memory_search", arguments: { query: "deploy", namespace: "projB" } }));
    assert.doesNotMatch(t, /B-SECRET/);
    await c.close();
  });
  test("read by id of a B note is refused, same answer as a missing id", async () => {
    const c = await open(TOK_A);
    const b = await c.callTool({ name: "memory_read", arguments: { id: idB } });
    const missing = await c.callTool({ name: "memory_read", arguments: { id: 99999 } });
    assert.doesNotMatch(text(b), /B-SECRET/);
    assert.equal(b.isError, true);
    assert.equal(text(b).replace(String(idB), "N"), text(missing).replace("99999", "N"));
    const ok = text(await c.callTool({ name: "memory_read", arguments: { id: idA } }));
    assert.match(ok, /A-SECRET/);
    await c.close();
  });
  test("list and the multi-id read show no B note", async () => {
    const c = await open(TOK_A);
    assert.doesNotMatch(text(await c.callTool({ name: "memory_list", arguments: { namespace: "projB" } })), /deploy b/);
    assert.doesNotMatch(text(await c.callTool({ name: "memory_read", arguments: { ids: [idA, idB] } })), /B-SECRET/);
    await c.close();
  });
  test("an unpinned operator token sees both projects (by design)", async () => {
    const c = await open(TOK_OP);
    const t = text(await c.callTool({ name: "memory_search", arguments: { query: "deploy" } }));
    assert.match(t, /A-SECRET/); assert.match(t, /B-SECRET/);
    await c.close();
  });
});
