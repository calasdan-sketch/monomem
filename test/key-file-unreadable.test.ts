// A key file that is there but cannot be looked at for a moment used to read as "no key file". On Windows a virus
// scanner or an indexer can hold a file for a moment, for example a key file just written. A note written then was
// stored in plain text on an encrypted store, and `ensureKey` (`monomem encrypt enable`) wrote a new key over the one
// that opens the notes. Now only a missing file means "no key": anything else is tried again for about a second, then
// refused, and nothing is written.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DANGLING_LINK, encryptionEnabled, ensureKey, keyPath, KeyFileUnreadableError, loadKey } from "../src/crypto.js";
import { Store, type NoteRecord } from "../src/store.js";
import { MissingKeyError } from "../src/errors.js";
import { keyBusy } from "./key-busy.js";
import { spySql } from "./sql-spy.js";

/** One long word that no hex or base64 text spells by chance: found wherever a copy of the note's text is. */
const WORD = "quillomarvendite";
const TEXT = `Staging listens on ${WORD}.`;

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

// 1.14.0 review, LOW: the file is there at the stat and gone at the read. That is "no key" now, and a store with sealed
// notes then refuses the write, as it does for a missing file (35e4aa6 skipped that check here and stored the note plain).
test("a key file gone between the stat and the read: the sealed-rows check refuses the write, nothing plain is stored", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  const db = join(dir, "state.db");
  const server = new Store(db); // a long-running process, opened before encryption was turned on
  try {
    server.create({ namespace: "work", title: "a", body: "first" });
    const key = ensureKey(dir); // `monomem encrypt enable` from another process: a key, every body sealed
    const cli = new Store(db);
    cli.encryptAll(key);
    cli.close();
    let reads = 0;
    assert.throws(() => keyBusy(keyPath(dir), (_n, look) => (look === "read" && ++reads === 1 ? "ENOENT" : false), () => write(server)), MissingKeyError);
    const plain = server.db.prepare("SELECT count(*) AS n FROM notes WHERE body_enc IS NULL").get() as { n: number };
    assert.equal(Number(plain.n), 0, "a note was stored in plain text next to sealed ones");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// 1.14.0 review, LOW: only a failure that can clear by itself is tried again, and a failure is remembered for about a
// second, so a lasting one does not cost a second-long wait on every write and every search.
test("a lasting permission error fails at once: one look, no wait", () => {
  withStore((store, dir) => {
    let looks = 0;
    const t0 = performance.now();
    assert.throws(() => keyBusy(keyPath(dir), () => (looks++, "EACCES"), () => write(store)), (e: unknown) => e instanceof KeyFileUnreadableError && e.why === "EACCES");
    assert.equal(looks, 1, `the key file was looked at ${looks} times`);
    assert.ok(performance.now() - t0 < 500, "it waited before failing");
  });
});

test("after a failure, looks at the key file fail at once for about a second (no second wait); a temporary one is still tried again", () => {
  withStore((store, dir) => {
    let looks = 0;
    keyBusy(keyPath(dir), () => (looks++, "EBUSY"), () => {
      assert.throws(() => write(store), KeyFileUnreadableError);
      assert.ok(looks > 1, "a temporary failure was not tried again");
      const first = looks;
      const t0 = performance.now();
      assert.throws(() => write(store), KeyFileUnreadableError);
      assert.equal(looks, first, "the second write looked at the key file again");
      assert.ok(performance.now() - t0 < 200, "the second write waited");
    });
  });
});

// 1.14.0 review, LOW: ensureKey looked, then renamed its new key into place, so a key file made in between was replaced.
test("ensureKey never writes over a key file that appeared after it looked: it takes that key", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  try {
    const key = ensureKey(dir);
    // The first look says "no file" (as if another process made the key just after it), the file is there all along.
    const got = keyBusy(keyPath(dir), (n) => (n === 1 ? "ENOENT" : false), () => ensureKey(dir));
    assert.ok(got.equals(key), "ensureKey gave a new key");
    assert.ok(readFileSync(keyPath(dir)).equals(key), "the key file was replaced");
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".tmp-")), [], "a temp key file was left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 1.14.0 review, MEDIUM: a key kept on a removable drive, linked from the data folder. With the drive gone the link points
// nowhere: that is "cannot be read", never "no key", so nothing is stored plain and `encrypt enable` makes no new key.
test("a link to a key file that is not there is \"cannot be read\", not \"no key\"", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  try {
    try {
      symlinkSync(join(dir, "drive", ".key"), keyPath(dir));
    } catch {
      return void t.skip("this system does not let the test make a symbolic link");
    }
    assert.equal(encryptionEnabled(dir), true);
    assert.throws(() => loadKey(dir), (e: unknown) => e instanceof KeyFileUnreadableError && e.why === DANGLING_LINK && /Do not make a new key/.test(e.message));
    assert.throws(() => ensureKey(dir), KeyFileUnreadableError);
    assert.ok(lstatSync(keyPath(dir)).isSymbolicLink(), "the link was replaced by a new key file");
    assert.throws(() => new Store(join(dir, "state.db")).close(), KeyFileUnreadableError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the error's words fit the cause, and the words for another machine name no path", () => {
  const p = join(tmpdir(), "x", ".key");
  const busy = new KeyFileUnreadableError(p, "EBUSY");
  assert.match(busy.message, /Another program may hold it for a moment \(for example a virus scanner/);
  assert.equal(busy.temporary, true);
  const denied = new KeyFileUnreadableError(p, "EACCES");
  assert.match(denied.message, /Check its permissions/);
  assert.doesNotMatch(denied.message, /virus scanner/);
  assert.equal(denied.temporary, false);
  assert.match(new KeyFileUnreadableError(p, DANGLING_LINK).message, /Connect the drive/);
  for (const e of [busy, denied, new KeyFileUnreadableError(p, DANGLING_LINK)]) {
    assert.ok(e.message.includes(p), "the local message names the file");
    assert.ok(!e.remote.includes(p) && !e.remote.includes(".key"), `the remote words name the file: ${e.remote}`);
    assert.equal((e as { code?: unknown }).code, undefined, "a code would make Store.isReadOnlyError call it a read-only folder");
  }
});
