// Shared by the multi-chat tests: two or more MCP clients on one in-memory store, each with its own chat label.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp-server-core.js";
import { setProcessWriter } from "../src/actor.js";
import { DEFAULT_TOOLS } from "../src/mcp/tool-names.js";
import type { Store } from "../src/store.js";
import type { ConnectionCtx } from "../src/mcp/shared.js";

export interface Chat {
  client: Client;
  /** Parsed JSON of the first content block. */
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  /** The raw result (every content block). */
  raw(name: string, args?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

export function parseFirst(result: any): any {
  const text = result.content[0].text as string;
  const i = text.indexOf("{");
  return i >= 0 ? JSON.parse(text.slice(i)) : text;
}

/** A stdio-like connection (local, no token) to `store`, labelled as chat `chat` of the app writer `stdio:app`. */
export async function openChat(store: Store, chat: string | undefined, extra: Partial<ConnectionCtx> = {}, opts: { tools?: "all" } = {}): Promise<Chat> {
  const writer = `stdio:${(chat ?? "app").split("@")[0]}` as const;
  setProcessWriter(writer);
  // tools: the shipped 1.6 default set (the suite's own default is the older legacy-1.5 profile)
  const server = createMcpServer(store, "admin", opts.tools ? { tools: "all" as const } : { tools: DEFAULT_TOOLS }, { local: true, ...(chat ? { chat } : {}), ...extra });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([client.connect(ct), server.connect(st)]);
  const raw = async (name: string, args: Record<string, unknown> = {}): Promise<any> => (setProcessWriter(writer), client.callTool({ name, arguments: args })); // one process, many fake apps: the writer is set per call
  return { client, raw, call: async (n, a) => parseFirst(await raw(n, a)), close: () => client.close() };
}
