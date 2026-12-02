// One stdio MCP connection: the server, its transport and the handshake handling. Used by mcp-stdio.ts (one connection per
// process, the streams are the process's own) and by the opt-in warm daemon (src/warm/daemon.ts, one connection per forwarded
// socket, `perConnection`: the writer marker then lives on the connection, not on the process).
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Readable, Writable } from "node:stream";
import type { Store } from "../store.js";
import { createMcpServer } from "../mcp-server-core.js";
import type { ServerNamespaceOpts } from "../namespace.js";
import type { Sensitivity } from "../sensitivity.js";
import { adoptClientWriter, writerFromClientName } from "./client-writer.js";
import { chatLabel } from "../chat.js";
import { audit, printable } from "../security.js";

/** How long to wait for the app to say which folder it has open (MCP roots) before keeping the launch folder. */
const ROOTS_WAIT_MS = 30_000;

export interface StdioConnOpts {
  stdin?: Readable;
  stdout?: Writable;
  cwd: string;
  /** The launch writer marker ("stdio", or "stdio:<app>" from MONOMEM_CLIENT). */
  writer: "stdio" | `stdio:${string}`;
  maxSensitivity?: Sensitivity;
  nsOpts?: ServerNamespaceOpts | null;
  /** The launcher's MONOMEM_CLIENT, so a client name from the handshake never replaces an operator-set one (daemon only). */
  clientEnv?: string;
  /** Keep the writer on this connection (the daemon serves several); false = set it for the whole process (a stdio process serves one). */
  perConnection?: boolean;
}

export async function connectStdio(store: Store, o: StdioConnOpts) {
  const stdio = { writer: o.writer as string };
  // The connection's folder is read per call, so adopting the client's workspace root (below) applies to later writes.
  const conn: { local: true; cwd: string; chat?: string; writer?: string; maxSensitivity?: Sensitivity } = { local: true, cwd: o.cwd };
  if (o.maxSensitivity) conn.maxSensitivity = o.maxSensitivity;
  if (o.perConnection) conn.writer = stdio.writer;
  const server = createMcpServer(store, "admin", o.nsOpts ?? undefined, conn);
  const transport = new StdioServerTransport(o.stdin, o.stdout);
  // The client's own name from the initialize handshake goes to the audit log, labelled as a claim: any program can
  // send any clientInfo. Without MONOMEM_CLIENT it names the writer (stdio:<app>, a claim like MONOMEM_CLIENT); it is no access decision.
  server.server.oninitialized = (): void => {
    const c = server.server.getClientVersion();
    if (o.perConnection) {
      // Once only, like adoptClientWriter: a second `initialized` never renames the connection.
      if (stdio.writer === "stdio") stdio.writer = writerFromClientName(c?.name, { MONOMEM_CLIENT: o.clientEnv }) ?? stdio.writer;
      conn.writer = stdio.writer;
    } else {
      stdio.writer = adoptClientWriter(c?.name, stdio.writer);
    }
    conn.chat = chatLabel(stdio.writer); // this window's own name and marker (a claim like the app name, not a login) // no MONOMEM_CLIENT: stdio:<app> from the handshake, so apps get their own flood budget
    audit({ op: "mcp.connect", label: stdio.writer, kind: "connection", detail: `claimed clientInfo: ${printable(c?.name, 60)} ${printable(c?.version, 30)}; chat ${conn.chat}` });
    // C18: an app that launches this server outside the project (Cursor's global config, Claude Desktop, Codex) can still say
    // which workspace it has open (MCP roots). A single file:// root becomes the folder later writes record (notes.writer_cwd),
    // so session start can rank this project's notes first. No roots, an error or a slow answer: the launch folder stays.
    // Trust: this folder also matches hook-session taint (live and late, retroTaint) and the echo guard. Like the launch folder
    // it is the app's own claim (the app is the party that chose the launch folder too; an agent cannot set either). With
    // SEVERAL roots the agent may work in any of them, so picking one could miss a tainted session in another: the launch
    // folder stays (a home or app folder matches every session or none; none = the worst case, every open window applies).
    // Adopting a root is audited, so a person can see the claim.
    if (!server.server.getClientCapabilities()?.roots) return;
    // Waiting costs nothing (writes before the answer keep the launch folder), so the wait is long: a 2 s limit lost the
    // project folder for the whole session on a busy machine (seen on a loaded CI runner, every write ~2 s).
    server.server
      .listRoots(undefined, { timeout: ROOTS_WAIT_MS })
      .then((r) => {
        const files = r.roots.filter((x) => x.uri.startsWith("file:"));
        if (files.length !== 1) return;
        conn.cwd = fileURLToPath(files[0].uri);
        audit({ op: "mcp.root", label: stdio.writer, kind: "connection", detail: `writer folder from the app's MCP root: ${printable(conn.cwd, 200)}` });
      })
      .catch(() => {});
  };

  await server.connect(transport);

  // Blank / whitespace-only lines are keepalives, not messages: swallow them
  // instead of answering -32700. (The SDK's line reader has no hook for this,
  // so we wrap its readMessage and drop empty lines from the buffer first.)
  {
    const rb = (transport as unknown as { _readBuffer?: { _buffer?: Buffer; readMessage: () => unknown } })._readBuffer;
    if (rb && typeof rb.readMessage === "function") {
      const orig = rb.readMessage.bind(rb);
      rb.readMessage = () => {
        for (;;) {
          const buf = rb._buffer;
          const nl = buf ? buf.indexOf(0x0a) : -1;
          if (!buf || nl === -1 || buf.toString("utf8", 0, nl).trim() !== "") break;
          rb._buffer = buf.subarray(nl + 1);
        }
        return orig();
      };
    }
  }

  // JSON-RPC requires an error reply to a request that cannot be parsed:
  // -32700 for malformed JSON, -32600 for JSON that is not a valid message.
  // The SDK only reports these to onerror (nothing goes back on stdout), so a
  // client that sent `{bad` would wait forever. Chain after connect(), which
  // installs its own handler.
  const sdkOnError = transport.onerror;
  transport.onerror = (err: Error) => {
    sdkOnError?.(err);
    const parseError = err instanceof SyntaxError;
    const invalid = err?.name === "ZodError";
    if (!parseError && !invalid) return;
    void transport
      .send({
        jsonrpc: "2.0",
        id: null,
        error: parseError
          ? { code: -32700, message: "Parse error: request is not valid JSON" }
          : { code: -32600, message: "Invalid Request: not a JSON-RPC 2.0 message" },
      } as unknown as Parameters<typeof transport.send>[0])
      .catch(() => {});
  };
  return { server, transport };
}
