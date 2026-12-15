// Polish round after the 2026-12-15 security review: the three items left open by its first patch.
//  - a signed-in caller's request body now has an idle limit (AUTHED_BODY_IDLE_MS) instead of none
//  - GET /export stops waiting for "drain" when the client disconnects, and the cut-off export is still logged
//  - tokens-admin writeRaw restricts the key file on Windows like token-file.ts save() (Windows only: checked by reading here)
import "./setup-env.js";
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import type { IncomingMessage } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readBody, AUTHED_BODY_IDLE_MS } from "../src/http-common.js";
import { Store } from "../src/store.js";
import { createApiServer } from "../src/api.js";

test("a signed-in body that stops arriving ends after AUTHED_BODY_IDLE_MS, not the 300 s request timeout", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const req = new PassThrough() as unknown as IncomingMessage & PassThrough;
    let destroyed = false;
    (req as unknown as { socket: { destroy(): void } }).socket = { destroy: () => void (destroyed = true) };
    const read = readBody(req);
    req.write('{"title":"half');
    mock.timers.tick(AUTHED_BODY_IDLE_MS - 1);
    assert.equal(destroyed, false, "not cut off before the idle limit");
    req.write(' a title"'); // a byte re-arms the timer
    mock.timers.tick(AUTHED_BODY_IDLE_MS - 1);
    assert.equal(destroyed, false, "a body that keeps arriving is not cut off");
    mock.timers.tick(2);
    await assert.rejects(read, /timed out/);
    assert.equal(destroyed, true, "the connection is closed");
  } finally {
    mock.timers.reset();
  }
  assert.ok(AUTHED_BODY_IDLE_MS >= 10_000 && AUTHED_BODY_IDLE_MS <= 120_000, "a sane limit for a signed-in upload");
});

test("an export whose client disconnects finishes on the server and is logged as cut off", async () => {
  const store = new Store(":memory:");
  const big = "x".repeat(4000);
  store.transaction(() => {
    for (let i = 0; i < 3000; i++) store.create({ title: `n${i}`, body: big }, { skipEdges: true, lint: "none" });
  });
  const server = createApiServer(store, [{ token: "polish-admin-token-0123456789", scope: "admin", label: "op" }]);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  try {
    // Read a little, then stop reading and hang up: the server's socket buffer fills and its write waits for "drain".
    await new Promise<void>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/export", headers: { Authorization: "Bearer polish-admin-token-0123456789" } }, (res) => {
        res.once("data", () => {
          res.pause();
          setTimeout(() => {
            req.destroy();
            resolve();
          }, 300);
        });
      });
      req.on("error", () => resolve());
      req.setTimeout(20_000, () => reject(new Error("no export data")));
      req.end();
    });
    // The handler must reach its end (and log) within a moment, not hang on a "drain" that never comes.
    const deadline = Date.now() + 10_000;
    let row: { results: number } | undefined;
    while (Date.now() < deadline) {
      row = store.db.prepare("SELECT results FROM access_log WHERE tool = 'GET /export' ORDER BY rowid DESC LIMIT 1").get() as { results: number } | undefined;
      if (row) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(row, "the cut-off export was logged");
    assert.ok(row!.results < 3000, `only part of the store left (${row!.results} notes)`);
    // The server still answers.
    const h = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(h.status, 200);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    store.close();
  }
});

test("tokens-admin writes the key file and its backup with the Windows ACL lockdown (read check)", () => {
  const src = readFileSync(fileURLToPath(new URL("../../src/tokens-admin.ts", import.meta.url)), "utf8");
  const body = src.slice(src.indexOf("function writeRaw"), src.indexOf("export const newTokenValue"));
  assert.match(body, /restrictFile\(tmp\)/, "the new key file is restricted before the rename");
  assert.match(body, /restrictFile\(f \+ "\.bak"\)/, "the backup copy is restricted");
  assert.ok(body.indexOf("restrictFile(tmp)") < body.indexOf("renameSync(tmp, f)"), "restricted before it takes the real name");
});
