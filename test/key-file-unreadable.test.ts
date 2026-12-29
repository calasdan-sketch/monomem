// A key file that is there but cannot be looked at for a moment used to read as "no key file". On Windows a virus
// scanner or an indexer can hold a file for a moment, for example a key file just written. A note written then was
// stored in plain text on an encrypted store, and `ensureKey` (`monomem encrypt enable`) wrote a new key over the one
// that opens the notes. Now only a missing file means "no key": anything else is tried again for about a second, then
// refused, and nothing is written.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptionEnabled, ensureKey, keyPath, KeyFileUnreadableError, loadKey } from "../src/crypto.js";
import { Store, type NoteRecord } from "../src/store.js";
import { spySql } from "./sql-spy.js";

/** One long word that no hex or base64 text spells by chance: found wherever a copy of the note's text is. */
const WORD = "quillomarvendite";
const TEXT = `Staging listens on ${WORD}.`;

type Look = "stat" | "exists" | "read";

/**
 * Run `fn` while the key file at `p` cannot be looked at (EBUSY) on the looks for which `busy` says so. `n` counts every
 * look at that file from 1: a stat, an exists check (which says "no file" on any error, as it always has) or a read.
 */
function keyBusy<T>(p: string, busy: (n: number, look: Look) => boolean, fn: () => T): T {
  const real = { statSync: fs.statSync, existsSync: fs.existsSync, readFileSync: fs.readFileSync };
  let n = 0;
  const fails = (path: unknown, look: Look): boolean => String(path) === p && busy(++n, look);
  const ebusy = (look: Look): Error => Object.assign(new Error(`EBUSY: resource busy or locked, ${look} '${p}'`), { code: "EBUSY" });
  Object.assign(fs, {
    statSync: (path: string, ...a: unknown[]) => {
      if (fails(path, "stat")) throw ebusy("stat");
      return (real.statSync as (...x: unknown[]) => unknown)(path, ...a);
    },
    existsSync: (path: string) => (fails(path, "exists") ? false : real.existsSync(path)),
    readFileSync: (path: string, ...a: unknown[]) => {
      if (fails(path, "read")) throw ebusy("read");
      return (real.readFileSync as (...x: unknown[]) => unknown)(path, ...a);
    },
  });
  syncBuiltinESMExports();
  try {
    return fn();
  } finally {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  }
}

/** An encrypted store in a new folder. After `fn`, the store is closed and no file in the folder holds WORD. */
function withStore(fn: (store: Store, dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  try {
    ensureKey(dir);
    const store = new Store(join(dir, "state.db"));
    try {
      fn(store, dir);
    } finally {
      store.close();
    }
    for (const f of readdirSync(dir).filter((f) => f.startsWith("state.db"))) {
      assert.ok(!readFileSync(join(dir, f)).toString("latin1").toLowerCase().includes(WORD), `the note's text is in ${f} in plain text`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const write = (store: Store): NoteRecord => store.create({ namespace: "work", title: "Port note", body: TEXT });

function assertSealed(store: Store, id: number): void {
  const row = store.db.prepare("SELECT body, body_enc FROM notes WHERE id = ?").get(id) as { body: string; body_enc: string | null };
  assert.equal(row.body, "", "the text was stored in plain text");
  assert.ok(row.body_enc, "the text was not sealed");
  assert.equal(store.read(id)?.body, TEXT);
}

// A write looks at the key file twice before its text is stored: whether to seal it, then just before sealing.
for (const [n, which] of [[1, "whether to seal"], [2, "just before sealing"]] as const) {
  test(`a note is still sealed when the key file cannot be looked at for a moment (${which})`, () => {
    withStore((store, dir) => {
      const spy = spySql([WORD]);
      let note: NoteRecord;
      try {
        note = keyBusy(keyPath(dir), (i) => i === n, () => write(store));
      } finally {
        spy.stop();
      }
      assertSealed(store, note.id);
      assert.deepEqual(spy.hits, [], "the text was sent to SQLite in plain text");
    });
  });
}

test("a note is refused, and nothing is written, while the key file stays unreadable; once it can be read, writes go on", () => {
  withStore((store, dir) => {
    const count = (): number => Number((store.db.prepare("SELECT count(*) AS n FROM notes").get() as { n: number }).n);
    const before = count();
    const spy = spySql([WORD]);
    try {
      assert.throws(
        () => keyBusy(keyPath(dir), () => true, () => write(store)),
        (e: unknown) => e instanceof KeyFileUnreadableError && /cannot be read \(EBUSY\)\. Nothing was changed/.test(e.message)
      );
    } finally {
      spy.stop();
    }
    assert.deepEqual(spy.hits, [], "the text was sent to SQLite in plain text");
    assert.equal(count(), before, "a row was written");
    assertSealed(store, write(store).id);
  });
});

test("a note sealed and saved is reported saved when the key file cannot be looked at just after", () => {
  withStore((store, dir) => {
    // Looks 1 and 2 are the two checks before the text is stored; the conflict-link step after the commit looks again.
    const note = keyBusy(keyPath(dir), (i) => i >= 3, () => write(store));
    assertSealed(store, note.id);
  });
});

test("ensureKey (encrypt enable) keeps a key it cannot look at for a moment: it never writes a new key over it", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  try {
    const key = ensureKey(dir);
    const again = keyBusy(keyPath(dir), (i) => i === 1, () => ensureKey(dir));
    assert.ok(again.equals(key), "ensureKey gave a new key");
    assert.ok(readFileSync(keyPath(dir)).equals(key), "the key file was replaced");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loadKey tries a failed read again; while the key file cannot be looked at, encryption reads as on and loadKey refuses; only a missing file is no key", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  try {
    const key = ensureKey(dir);
    const p = keyPath(dir);
    let reads = 0;
    const got = keyBusy(p, (_n, look) => look === "read" && ++reads === 1, () => loadKey(dir));
    assert.ok(got?.equals(key), "loadKey did not give the key after one failed read");
    assert.equal(keyBusy(p, () => true, () => encryptionEnabled(dir)), true);
    assert.throws(() => keyBusy(p, () => true, () => loadKey(dir)), KeyFileUnreadableError);
    unlinkSync(p);
    assert.equal(encryptionEnabled(dir), false);
    assert.equal(loadKey(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
