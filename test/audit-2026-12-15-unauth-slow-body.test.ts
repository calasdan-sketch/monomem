// Security audit 2026-12-15: the 2026-11-23 fix bounded slow request bodies only on the routes that read a body before
// sign-in (POST /login, OAuth). Any other route answered a caller with no key (401), a wrong Host (403) or a rate limit
// (429) at once, but Node kept the socket open while the client kept dripping the body it announced, up to
// requestTimeout (300 s). A few hundred such sockets fill MONOMEM_MAX_CONNECTIONS (512) without any key. Now a refused
// request whose body has not fully arrived is closed as soon as its answer is sent, on both the REST and the MCP port.
import { slow } from "./setup-env.js";
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Store } from "../src/store.js";
import { createApiServer } from "../src/api.js";
import { createMcpHttpServer } from "../src/mcp-http.js";
import { REFUSED_LINGER_MS } from "../src/http-common.js";

const TOKEN = "audit-1215-token-0123456789abcdef0123";

/**
 * Like dripRequest, but the client keeps its own side open after the server ends (allowHalfOpen) and keeps sending for
 * `keepSendingMs` after the reply has arrived, then ends. Resolves with the status line, whether the server ended the
 * connection normally, the error code if the connection was reset, and how long after the reply the socket closed.
 */
function sendAfterReply(port: number, head: string, keepSendingMs: number): Promise<{ status: string; ended: boolean; resetCode: string; closedAfterReplyMs: number }> {
  return new Promise((resolve) => {
    let got = "";
    let ended = false;
    let resetCode = "";
    let repliedAt = 0;
    let drip: NodeJS.Timeout | undefined;
    const s = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    s.on("data", (d) => {
      got += d.toString();
      if (repliedAt || !got.includes("\r\n\r\n")) return;
      repliedAt = Date.now();
      drip = setInterval(() => {
        if (s.destroyed || s.writableEnded) return;
        if (Date.now() - repliedAt >= keepSendingMs) {
          clearInterval(drip);
          s.end();
          return;
        }
        s.write("a");
      }, 20);
    });
    s.on("end", () => (ended = true));
    s.on("error", (e: NodeJS.ErrnoException) => (resetCode = e.code ?? "error"));
    s.on("close", () => {
      clearInterval(drip);
      resolve({ status: got.split("\r\n")[0] ?? "", ended, resetCode, closedAfterReplyMs: repliedAt ? Date.now() - repliedAt : -1 });
    });
    s.write(head + "Content-Type: application/json\r\nContent-Length: 100000000\r\n\r\n{");
  });
}

/** Send headers announcing a big body, then drip it. Resolves with how long the socket lived (-1: still open at `waitMs`) and the status line. */
function dripRequest(port: number, head: string, waitMs = 3000): Promise<{ closedAfterMs: number; status: string }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let got = "";
    const s = net.connect(port, "127.0.0.1");
    s.on("data", (d) => (got += d.toString()));
    s.on("error", () => {});
    const drip = setInterval(() => {
      if (!s.destroyed) s.write("a");
    }, 50);
    const done = (ms: number): void => {
      clearInterval(drip);
      clearTimeout(timer);
      s.destroy();
      resolve({ closedAfterMs: ms, status: got.split("\r\n")[0] ?? "" });
    };
    s.on("close", () => done(Date.now() - t0));
    const timer = setTimeout(() => done(-1), waitMs);
    s.write(head + "Content-Type: application/json\r\nContent-Length: 100000000\r\n\r\n{");
  });
}

describe("a refused request cannot hold its connection by dripping a body", () => {
  let store: Store;
  let api: Server;
  let mcp: Server;
  let apiPort: number;
  let mcpPort: number;
  before(async () => {
    store = new Store(":memory:");
    api = createApiServer(store, TOKEN);
    mcp = createMcpHttpServer(store, TOKEN);
    await new Promise<void>((r) => api.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => mcp.listen(0, "127.0.0.1", r));
    apiPort = (api.address() as AddressInfo).port;
    mcpPort = (mcp.address() as AddressInfo).port;
  });
  after(async () => {
    for (const s of [api, mcp]) await new Promise<void>((r) => { s.close(() => r()); s.closeAllConnections(); });
    store.close();
  });

  test("REST: no key -> 401 is sent and the socket is closed at once", async () => {
    const r = await dripRequest(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    assert.match(r.status, /^HTTP\/1\.1 401/);
    assert.ok(r.closedAfterMs >= 0 && r.closedAfterMs < 2500, `socket stayed open (${r.closedAfterMs})`);
  });

  test("REST: a Host that is not ours -> 403 and closed", async () => {
    const r = await dripRequest(apiPort, "POST /notes HTTP/1.1\r\nHost: rebind.example\r\n");
    assert.match(r.status, /^HTTP\/1\.1 403/);
    assert.ok(r.closedAfterMs >= 0 && r.closedAfterMs < 2500, `socket stayed open (${r.closedAfterMs})`);
  });

  test("MCP: no key -> 401 is sent and the socket is closed at once", async () => {
    const r = await dripRequest(mcpPort, "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    assert.match(r.status, /^HTTP\/1\.1 401/);
    assert.ok(r.closedAfterMs >= 0 && r.closedAfterMs < 2500, `socket stayed open (${r.closedAfterMs})`);
  });

  test("MCP: an unknown route -> 404 and closed", async () => {
    const r = await dripRequest(mcpPort, "POST /nope HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    assert.match(r.status, /^HTTP\/1\.1 404/);
    assert.ok(r.closedAfterMs >= 0 && r.closedAfterMs < 2500, `socket stayed open (${r.closedAfterMs})`);
  });

  // Closing a socket that still has unread input makes the system reset the connection, and on Windows a reset can throw
  // away the reply before the client reads it: a CI run once got "" instead of the 401. The reply is now followed by a
  // normal end, and what the client still sends is read and dropped for a moment, so nothing answers it with a reset.
  test("REST: after the 401 the connection ends normally, and what the client still sends gets no reset", { timeout: 10_000 }, async () => {
    const r = await sendAfterReply(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n", 300);
    assert.match(r.status, /^HTTP\/1\.1 401/);
    assert.ok(r.ended, "the server did not end the connection normally");
    assert.equal(r.resetCode, "", "the client's bytes after the reply were answered with a reset");
  });

  test("MCP: after the 401 the connection ends normally, and what the client still sends gets no reset", { timeout: 10_000 }, async () => {
    const r = await sendAfterReply(mcpPort, "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n", 300);
    assert.match(r.status, /^HTTP\/1\.1 401/);
    assert.ok(r.ended, "the server did not end the connection normally");
    assert.equal(r.resetCode, "", "the client's bytes after the reply were answered with a reset");
  });

  test("a client that ignores the end and keeps sending is still cut off soon after the reply", { timeout: 15_000 }, async () => {
    const r = await sendAfterReply(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n", 60_000);
    assert.match(r.status, /^HTTP\/1\.1 401/);
    assert.ok(r.closedAfterReplyMs >= 0 && r.closedAfterReplyMs < slow(REFUSED_LINGER_MS + 1500), `the socket stayed open ${r.closedAfterReplyMs} ms after the reply`);
  });

  test("a signed-in upload is not cut off (it keeps requestTimeout and its body cap)", async () => {
    const r = await dripRequest(apiPort, `POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\n`, 1200);
    assert.equal(r.closedAfterMs, -1, "the signed-in request was closed while still sending");
  });

  test("an ordinary refused request still gets its answer, and a good one still works", async () => {
    const bad = await fetch(`http://127.0.0.1:${apiPort}/notes`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "t", body: "b" }) });
    assert.equal(bad.status, 401);
    const good = await fetch(`http://127.0.0.1:${apiPort}/notes`, { method: "POST", headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ title: "slow body audit", body: "a normal note" }) });
    assert.equal(good.status, 201);
  });
});
