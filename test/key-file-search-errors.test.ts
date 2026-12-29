// 1.14.0 review: a key file that is there but cannot be read, seen by search and by the callers on another machine. Search
// took it for "key gone": it dropped the body index and searched titles and tags only, without a word. MCP called it a busy
// database or an internal error, REST answered 500, and a read said "wrong key file, or the stored data was altered".
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { ensureKey, keyPath, KeyFileUnreadableError } from "../src/crypto.js";
import { Store } from "../src/store.js";
import { MissingKeyError, NoteUnreadableError } from "../src/errors.js";
import { errorFor } from "../src/mcp/shared.js";
import { isBusyError } from "../src/restore.js";
import { createApiServer } from "../src/api.js";
import { keyBusy } from "./key-busy.js";

const WORD = "quillomarvendite";

/** An encrypted store (a fake, throwaway key) in a new folder with one sealed note; removed after `fn`. */
async function withSealed(fn: (w: { dir: string; db: string; kp: string; store: Store; id: number }) => unknown): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "om-key-callers-"));
  const db = join(dir, "state.db");
  ensureKey(dir);
  const store = new Store(db);
  try {
    const id = store.create({ namespace: "work", title: "port note", body: `staging listens on ${WORD}` }).id;
    await fn({ dir, db, kp: keyPath(dir), store, id });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const denied = () => "EACCES"; // a lasting failure: fails at once, no waiting

// ---- search ----------------------------------------------------------------------------------------------------------

test("search keeps finding sealed body words from the index already built while the key file cannot be read", () =>
  withSealed(({ kp, store }) => {
    assert.equal(store.search(WORD, { namespace: "work" }).length, 1); // builds the body index while the key can be read
    const before = store.bodyIndexFallbacks();
    const hits = keyBusy(kp, denied, () => store.search(WORD, { namespace: "work" }));
    assert.equal(hits.length, 1, "body matches were dropped");
    assert.equal(store.bodySearchNotice(before), null);
  }));

test("a search before the body index is built, while the key file cannot be read: titles and tags only, and the reply says so", () =>
  withSealed(({ kp, store }) => {
    const before = store.bodyIndexFallbacks();
    const hits = keyBusy(kp, denied, () => store.search(WORD, { namespace: "work" }));
    assert.equal(hits.length, 0);
    assert.match(String(store.bodySearchNotice(before)), /bodies were not searched.*key file cannot be read right now \(EACCES\)/);
  }));

// ---- MCP, REST and the read path -------------------------------------------------------------------------------------

test("MCP: a key file that cannot be read is said in words about the key, with no path: not a busy database, not an internal error", () => {
  const p = join(tmpdir(), "somewhere", ".key");
  for (const e of [new KeyFileUnreadableError(p, "EBUSY"), new KeyFileUnreadableError(p, "EACCES"), new NoteUnreadableError(7, "x", new KeyFileUnreadableError(p, "EIO"))]) {
    const text = JSON.stringify(errorFor(e));
    assert.match(text, /key file/);
    assert.doesNotMatch(text, /internal error|database is busy|busy \(another program|wrong key file/i);
    assert.ok(!text.includes(p) && !text.includes("somewhere"), text);
    assert.equal(isBusyError(e), false, "a key file that cannot be read was taken for a busy database");
  }
});

test("REST: a write or a read while the key file cannot be read is a 503 with Retry-After, about the key, with no path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-callers-"));
  const db = join(dir, "state.db");
  const token = "key-callers-token-0123456789abcdef0123";
  const server = new Store(db); // opened before encryption was turned on: it holds no key of its own yet
  const srv = createApiServer(server, token);
  try {
    const id = server.create({ namespace: "work", title: "t", body: "a body" }).id;
    const other = new Store(db); // `monomem encrypt enable` from another process
    other.encryptAll(ensureKey(dir));
    other.close();
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const answers = await keyBusy(keyPath(dir), () => "EBUSY", async () => [
      await fetch(`${base}/notes`, { method: "POST", headers: h, body: JSON.stringify({ namespace: "work", title: "n", body: "b" }) }),
      await fetch(`${base}/notes/${id}`, { headers: h }),
    ]);
    for (const r of answers) {
      const text = await r.text();
      assert.equal(r.status, 503, text);
      assert.ok(r.headers.get("retry-after"), "no Retry-After");
      assert.match(text, /key file/);
      assert.ok(!text.includes(dir) && !text.includes(".key"), text);
    }
  } finally {
    await new Promise<void>((r) => srv.close(() => r()));
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a note read while the key file cannot be read is \"cannot be opened right now\", not \"wrong key file, or the stored data was altered\"", () => {
  const e = new NoteUnreadableError(3, "x", new KeyFileUnreadableError(join(tmpdir(), "k", ".key"), "EACCES"));
  assert.match(e.message, /note 3 cannot be opened right now: the encryption key file cannot be read \(EACCES\); nothing is wrong with the note/);
  assert.doesNotMatch(e.message, /wrong key file|altered/);
});

// ---- 1.14.0 review, round 3 ---------------------------------------------------------------------------------------------

// LOW: with the key file missing, a REST read of a sealed note answered 500 with the key's path (MONOMEM_KEY_FILE's too),
// and a write answered "internal error".
for (const viaEnv of [false, true]) {
  test(`REST: a sealed store whose key file is missing${viaEnv ? " (set with MONOMEM_KEY_FILE)" : ""}: reads and writes are a 503 about the key, with no path`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "om-key-search-"));
    const db = join(dir, "state.db");
    const token = "key-missing-token-0123456789abcdef0123";
    const before = process.env.MONOMEM_KEY_FILE;
    if (viaEnv) process.env.MONOMEM_KEY_FILE = join(dir, "usb", "monomem.key");
    let server: Store | null = null;
    let srv: ReturnType<typeof createApiServer> | null = null;
    try {
      ensureKey(dir); // a fake, throwaway key, at MONOMEM_KEY_FILE when that is set
      const seed = new Store(db);
      const id = seed.create({ namespace: "work", title: "t", body: "sealed body" }).id;
      seed.close();
      renameSync(keyPath(dir), join(dir, "moved-away"));
      server = new Store(db); // opened with the key missing
      srv = createApiServer(server, token);
      await new Promise<void>((r) => srv!.listen(0, "127.0.0.1", r));
      const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
      const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      for (const r of [await fetch(`${base}/notes/${id}`, { headers: h }), await fetch(`${base}/notes`, { method: "POST", headers: h, body: JSON.stringify({ namespace: "work", title: "n", body: "b" }) })]) {
        const text = await r.text();
        assert.equal(r.status, 503, text);
        assert.ok(r.headers.get("retry-after"), "no Retry-After");
        assert.match(text, /encryption key file is missing/);
        assert.ok(!text.includes(dir) && !/\.key|monomem\.key|internal error/.test(text), text);
      }
    } finally {
      if (srv) await new Promise<void>((r) => srv!.close(() => r()));
      server?.close();
      if (before === undefined) delete process.env.MONOMEM_KEY_FILE;
      else process.env.MONOMEM_KEY_FILE = before;
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test("MCP: a missing key file is said in words about the key, with no path", () => {
  const p = join(tmpdir(), "somewhere", ".key");
  for (const e of [new MissingKeyError(p, `Restore the key file ${p}`, `the key file ${p} is missing`), new NoteUnreadableError(4, "x", new MissingKeyError(p, `Restore ${p}`, `the key file ${p} is missing`))]) {
    const text = JSON.stringify(errorFor(e));
    assert.match(text, /encryption key file is missing/);
    assert.ok(!text.includes(p) && !text.includes("somewhere"), text);
  }
});

// ---- 1.14.0 review, round 4 ---------------------------------------------------------------------------------------------

// LOW (wording): for a refused write the words gave the reason for a read first ("sealed notes cannot be opened"). A write
// now says first that nothing was changed, then why; a read says which note could not be opened.
test("a refused write says first that nothing was changed, then why; a read says which note cannot be opened", () => {
  const p = join(tmpdir(), "somewhere", ".key");
  const text = (e: unknown): string => JSON.parse(JSON.stringify(errorFor(e))).content[0].text as string;
  for (const e of [new MissingKeyError(p, `Restore ${p}`, `the key file ${p} is missing`), new KeyFileUnreadableError(p, "EBUSY"), new KeyFileUnreadableError(p, "EACCES")]) {
    assert.match(text(e), /"error":"Nothing was changed: /, text(e));
  }
  assert.match(text(new NoteUnreadableError(4, "x", new MissingKeyError(p, `Restore ${p}`, `the key file ${p} is missing`))), /"error":"note 4 cannot be opened: /);
});
