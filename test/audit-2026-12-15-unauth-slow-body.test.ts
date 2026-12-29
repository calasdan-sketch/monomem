// Security audit 2026-12-15: the 2026-11-23 fix bounded slow request bodies only on the routes that read a body before
// sign-in (POST /login, OAuth). Any other route answered a caller with no key (401), a wrong Host (403) or a rate limit
// (429) at once, but Node kept the socket open while the client kept dripping the body it announced, up to
// requestTimeout (300 s). A few hundred such sockets fill MONOMEM_MAX_CONNECTIONS (512) without any key. Now a refused
// request whose body has not fully arrived gets its answer and then a normal end of the connection; what the client still
// sends is read and dropped, and the socket is closed REFUSED_LINGER_MS after the answer, or as soon as the client has
// sent REFUSED_LINGER_BYTES more, on both the REST and the MCP port.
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
const BIG_BODY = "Content-Type: application/json\r\nContent-Length: 100000000\r\n\r\n{";

type AfterReply = { got: string; status: string; ended: boolean; stoppedOnServerEnd: boolean; resetCode: string; closedAfterReplyMs: number };

/**
 * Send `head` + `rest` (by default: headers announcing a big body, and its first byte). Once the reply has arrived, write
 * `after` once, then keep sending `chunk` every `everyMs`. The client keeps its own side open after the server ends
 * (allowHalfOpen), the way a client that ignores the end would. It stops (ends its side) after `keepSendingMs`, or, with
 * `untilServerEnd`, three writes after it has seen the server's end (or at a deadline, if that end never comes).
 * Resolves with what came back, whether the server ended the connection, whether the client stopped because of that end,
 * the error code if the connection was reset, and how long after the reply the socket closed.
 */
function sendAfterReply(
  port: number,
  head: string,
  o: { keepSendingMs?: number; untilServerEnd?: boolean; chunk?: string | Buffer; everyMs?: number; after?: string; rest?: string },
): Promise<AfterReply> {
  return new Promise((resolve) => {
    let got = "";
    let ended = false;
    let writesAfterEnd = 0;
    let stoppedOnServerEnd = false;
    let resetCode = "";
    let repliedAt = 0;
    let drip: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    const s = net.connect({ port, host: "127.0.0.1", allowHalfOpen: true });
    const stop = (): void => {
      clearInterval(drip);
      clearTimeout(deadline);
      if (!s.destroyed && !s.writableEnded) s.end();
    };
    s.on("data", (d) => {
      got += d.toString();
      if (repliedAt || !got.includes("\r\n\r\n")) return;
      repliedAt = Date.now();
      if (o.after) s.write(o.after);
      if (o.untilServerEnd) deadline = setTimeout(stop, slow(2000));
      drip = setInterval(() => {
        if (s.destroyed || s.writableEnded) return;
        if (o.untilServerEnd && ended && ++writesAfterEnd > 3) {
          stoppedOnServerEnd = true;
          stop();
          return;
        }
        if (!o.untilServerEnd && Date.now() - repliedAt >= (o.keepSendingMs ?? 0)) {
          stop();
          return;
        }
        if (s.writableLength < 4 * 1024 * 1024) s.write(o.chunk ?? "a");
      }, o.everyMs ?? 20);
    });
    s.on("end", () => (ended = true));
    s.on("error", (e: NodeJS.ErrnoException) => (resetCode = e.code ?? "error"));
    s.on("close", () => {
      clearInterval(drip);
      clearTimeout(deadline);
      resolve({ got, status: got.split("\r\n")[0] ?? "", ended, stoppedOnServerEnd, resetCode, closedAfterReplyMs: repliedAt ? Date.now() - repliedAt : -1 });
    });
    s.write(head + (o.rest ?? BIG_BODY));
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
    s.write(head + BIG_BODY);
  });
}

/** The reply was followed by the server's normal end while the client was still sending, and nothing was reset. */
function assertNormalEnd(r: AfterReply, status: RegExp): void {
  assert.match(r.status, status);
  assert.ok(r.ended, "the server did not end the connection normally");
  assert.ok(r.stoppedOnServerEnd, "the client stopped sending before it saw the server's end");
  assert.equal(r.resetCode, "", "the client's bytes after the server's end were answered with a reset");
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

  test("REST: no key -> 401 is sent and the socket is closed soon after", async () => {
    const r = await dripRequest(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n");
    assert.match(r.status, /^HTTP\/1\.1 401/);
    assert.ok(r.closedAfterMs >= 0 && r.closedAfterMs < 2500, `socket stayed open (${r.closedAfterMs})`);
  });

  test("REST: a Host that is not ours -> 403 and closed", async () => {
    const r = await dripRequest(apiPort, "POST /notes HTTP/1.1\r\nHost: rebind.example\r\n");
    assert.match(r.status, /^HTTP\/1\.1 403/);
    assert.ok(r.closedAfterMs >= 0 && r.closedAfterMs < 2500, `socket stayed open (${r.closedAfterMs})`);
  });

  test("MCP: no key -> 401 is sent and the socket is closed soon after", async () => {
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
  // normal end, and what the client still sends is read and dropped, so nothing answers it with a reset. The client keeps
  // sending until it sees the server's end, sends three more bytes, and stops.
  test("REST: after the 401 the connection ends normally, and what the client still sends gets no reset", { timeout: 10_000 }, async () => {
    assertNormalEnd(await sendAfterReply(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n", { untilServerEnd: true }), /^HTTP\/1\.1 401/);
  });

  test("MCP: after the 401 the connection ends normally, and what the client still sends gets no reset", { timeout: 10_000 }, async () => {
    assertNormalEnd(await sendAfterReply(mcpPort, "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n", { untilServerEnd: true }), /^HTTP\/1\.1 401/);
  });

  // Node itself asks for the socket to be destroyed once a reply that closes the connection is sent; that would bring the
  // reset back for these requests (Python's urllib sends Connection: close).
  test("Connection: close and HTTP/1.0 get the same normal end", { timeout: 10_000 }, async () => {
    assertNormalEnd(await sendAfterReply(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n", { untilServerEnd: true }), /^HTTP\/1\.1 401/);
    assertNormalEnd(await sendAfterReply(mcpPort, "POST /mcp HTTP/1.0\r\nHost: 127.0.0.1\r\n", { untilServerEnd: true }), /^HTTP\/1\.[01] 401/);
  });

  test("a client that ignores the end and keeps sending is still cut off soon after the reply (401 and 403, REST and MCP)", { timeout: 20_000 }, async () => {
    const heads: Array<[number, string, RegExp]> = [
      [apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n", /^HTTP\/1\.1 401/],
      [apiPort, "POST /notes HTTP/1.1\r\nHost: rebind.example\r\n", /^HTTP\/1\.1 403/],
      [mcpPort, "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n", /^HTTP\/1\.1 401/],
    ];
    for (const [port, head, status] of heads) {
      const r = await sendAfterReply(port, head, { keepSendingMs: 60_000 });
      assert.match(r.status, status);
      assert.ok(r.closedAfterReplyMs >= 0 && r.closedAfterReplyMs < slow(REFUSED_LINGER_MS + 1500), `${head.split("\r\n")[0]}: the socket stayed open ${r.closedAfterReplyMs} ms after the reply`);
    }
  });

  // What the server reads and drops after the reply is capped, so a client that pours a body in fast is cut off before
  // the second is up; one that drips is cut off when it is.
  test("a client that pours a body in after the reply is cut off sooner than one that drips", { timeout: 20_000 }, async () => {
    const drip = await sendAfterReply(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n", { keepSendingMs: 60_000 });
    // A body announced as 1 TB, so the pouring never completes it within the second (a completed body would end it another way).
    const pour = await sendAfterReply(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n", {
      rest: "Content-Type: application/json\r\nContent-Length: 1000000000000\r\n\r\n{",
      keepSendingMs: 60_000,
      chunk: Buffer.alloc(256 * 1024, 97),
      everyMs: 1,
    });
    assert.match(pour.status, /^HTTP\/1\.1 401/);
    assert.ok(drip.closedAfterReplyMs >= REFUSED_LINGER_MS / 2, `the dripping client was cut off after ${drip.closedAfterReplyMs} ms, before the linger was up`);
    assert.ok(pour.closedAfterReplyMs >= 0 && pour.closedAfterReplyMs < drip.closedAfterReplyMs / 2, `the pouring client lasted ${pour.closedAfterReplyMs} ms, the dripping one ${drip.closedAfterReplyMs} ms`);
  });

  // During the linger Node still reads the connection: a request sent behind the refused body would run (with its side
  // effects) and its answer would be lost on the ended socket. It must not run at all.
  test("a request sent behind a refused one on the same connection does not run", { timeout: 10_000 }, async () => {
    const title = "pipelined behind a refused request";
    const note = JSON.stringify({ title, body: "must not be stored" });
    const signedIn = `POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(note)}\r\n\r\n${note}`;
    // The refused body is 5 bytes: "{" now, the other 4 after the reply, and the signed-in request right behind them.
    const r = await sendAfterReply(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n", {
      rest: "Content-Type: application/json\r\nContent-Length: 5\r\n\r\n{",
      after: `"a"}${signedIn}`,
      keepSendingMs: 0,
    });
    await new Promise((done) => setTimeout(done, 200)); // a handler that did start would have stored its note by now
    assert.match(r.status, /^HTTP\/1\.1 401/);
    assert.equal(r.got.split("HTTP/1.1 ").length - 1, 1, "a second answer came back on the ended connection");
    assert.ok(!store.list({ limit: 100 }).notes.some((n) => n.title === title), "the request sent behind the refused one was run");
  });

  // Skipping requests piped in behind a refused one would let a client with no key pour in thousands of them, each parsed
  // and kept until the socket closes, and stall the server (a review measured /health at seconds). After the refused reply
  // Node's parser is taken off the connection, so none of them is even read as a request, not even the ones Node would
  // answer itself (no Host: 400; an unknown Expect: 417).
  test("requests piped in behind a refused one are never read as requests", { timeout: 20_000 }, async () => {
    const piped = [
      "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n",
      "GET /health HTTP/1.1\r\n\r\n",
      "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nExpect: nope\r\n\r\n",
    ].join("");
    let requests = 0;
    const count = (): void => {
      requests++;
    };
    api.on("request", count);
    try {
      const r = await sendAfterReply(apiPort, "POST /notes HTTP/1.1\r\nHost: 127.0.0.1\r\n", {
        rest: "Content-Type: application/json\r\nContent-Length: 5\r\n\r\n{",
        after: `"a"}${piped.repeat(100)}`,
        chunk: piped,
        keepSendingMs: 300,
      });
      assert.match(r.status, /^HTTP\/1\.1 401/);
      assert.equal(r.got.split("HTTP/1.1 ").length - 1, 1, "an answer came back for a request piped in behind the refused one");
    } finally {
      api.off("request", count);
    }
    assert.equal(requests, 1, `${requests - 1} request(s) piped in behind the refused one were read`);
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
