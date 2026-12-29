// A key file that is there but cannot be looked at for a moment used to read as "no key file". On Windows a virus
// scanner or an indexer can hold a file for a moment, for example a key file just written. A note written then was
// stored in plain text on an encrypted store, and `ensureKey` (`monomem encrypt enable`) wrote a new key over the one
// that opens the notes. Now only a missing file means "no key": anything else is tried again for about a second, then
// refused, and nothing is written.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DANGLING_LINK, encryptionEnabled, ensureKey, keyPath, KeyFileUnreadableError, loadKey, missingKeyAdvice, setKeyWaitForTests, sweepKeyTemps } from "../src/crypto.js";
import { backupStore } from "../src/backup.js";
import { Store, type NoteRecord } from "../src/store.js";
import { MissingKeyError } from "../src/errors.js";
import { keyBusy, stoppedPid } from "./key-busy.js";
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
// The waits between tries are counted, not timed (setKeyWaitForTests): a loaded runner's clock cannot tell a wait from
// slow disk work.
const countWaits = <T>(fn: () => T): { out: T; waits: number[] } => {
  const waits: number[] = [];
  setKeyWaitForTests((ms) => void waits.push(ms));
  try {
    return { out: fn(), waits };
  } finally {
    setKeyWaitForTests(undefined);
  }
};

test("a lasting permission error fails at once: one look, no wait", () => {
  withStore((store, dir) => {
    let looks = 0;
    const { waits } = countWaits(() =>
      assert.throws(() => keyBusy(keyPath(dir), () => (looks++, "EACCES"), () => write(store)), (e: unknown) => e instanceof KeyFileUnreadableError && e.why === "EACCES")
    );
    assert.equal(looks, 1, `the key file was looked at ${looks} times`);
    assert.deepEqual(waits, [], "it waited before failing");
  });
});

test("after a failure, looks at the key file fail at once for about a second (no second wait); a temporary one is still tried again", () => {
  withStore((store, dir) => {
    let looks = 0;
    keyBusy(keyPath(dir), () => (looks++, "EBUSY"), () => {
      const first = countWaits(() => assert.throws(() => write(store), KeyFileUnreadableError));
      assert.ok(looks > 1, "a temporary failure was not tried again");
      assert.deepEqual(first.waits, [20, 40, 80, 160, 320, 480], "the tries of a temporary failure: about a second of waits");
      const looked = looks;
      const second = countWaits(() => assert.throws(() => write(store), KeyFileUnreadableError));
      assert.equal(looks, looked, "the second write looked at the key file again");
      assert.deepEqual(second.waits, [], "the second write waited");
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

// ---- 1.14.0 review, round 2 ---------------------------------------------------------------------------------------------

// MEDIUM: "no sealed rows" was remembered from before encryption was turned on, and it was cleared only after the new key
// loaded. A load that threw kept it; with the key file then gone, the sealed-rows check was skipped and a note went in plain.
test("a first load of a new key that fails, then the key file gone: the sealed-rows check still runs, nothing is stored plain", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  const db = join(dir, "state.db");
  const server = new Store(db); // a long-running process from before encryption was turned on
  try {
    server.create({ namespace: "work", title: "a", body: "first, plain" }); // no key yet: "no sealed rows" is remembered
    const cli = new Store(db); // `monomem encrypt enable` from another process
    cli.encryptAll(ensureKey(dir));
    cli.close();
    assert.throws(() => keyBusy(keyPath(dir), (_n, look) => (look === "read" ? "EACCES" : false), () => write(server)), KeyFileUnreadableError);
    renameSync(keyPath(dir), keyPath(dir) + ".elsewhere"); // then the key file goes missing (a drive unplugged)
    assert.throws(() => write(server), MissingKeyError);
    const plain = server.db.prepare("SELECT count(*) AS n FROM notes WHERE body_enc IS NULL").get() as { n: number };
    assert.equal(Number(plain.n), 0, "a note was stored in plain text next to sealed ones");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// LOW: on Windows a scanner can hold the temp copy of a new key, so removing it failed: the error replaced the success
// (the key had been made) and a second copy of the key stayed beside it.
test("the temp copy of a new key cannot be removed at once: the key is still made without an error, and a sweep removes the copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  const realRm = fs.rmSync;
  try {
    Object.assign(fs, {
      rmSync: (p: string, ...a: unknown[]) => {
        if (String(p).includes(".key.tmp-")) throw Object.assign(new Error(`EBUSY: injected by the test, unlink '${p}'`), { code: "EBUSY" });
        return (realRm as (...x: unknown[]) => unknown)(p, ...a);
      },
    });
    syncBuiltinESMExports();
    let key: Buffer;
    try {
      key = ensureKey(dir);
    } finally {
      Object.assign(fs, { rmSync: realRm });
      syncBuiltinESMExports();
    }
    assert.ok(readFileSync(keyPath(dir)).equals(key), "the key file does not hold the key that was returned");
    sweepKeyTemps(keyPath(dir));
    assert.deepEqual(readdirSync(dir).filter((f) => f.includes(".tmp-")), [], "a temp copy of the key was left");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a temp copy of the key that a stopped process left is swept by the next key creation and by encrypt disable", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  try {
    const gone = stoppedPid(); // a process that has exited
    const key = ensureKey(dir);
    const s = new Store(join(dir, "state.db"));
    s.create({ namespace: "work", title: "t", body: "sealed body" });
    s.close();
    writeFileSync(`${keyPath(dir)}.tmp-${gone}-0a1b2c3d`, key, { mode: 0o600 }); // a second copy of the key, left behind
    ensureKey(dir);
    assert.ok(!existsSync(`${keyPath(dir)}.tmp-${gone}-0a1b2c3d`), "ensureKey left the copy");
    writeFileSync(`${keyPath(dir)}.tmp-${gone}`, key, { mode: 0o600 }); // the name an older version used
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const r = spawnSync(process.execPath, ["--no-warnings", cli, "encrypt", "disable", "--yes"], { env: { ...process.env, MONOMEM_HOME: dir, HOME: dir, MONOMEM_DB_PATH: join(dir, "state.db") }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.deepEqual(readdirSync(dir).filter((f) => f.startsWith(".key")), [], "encrypt disable left a copy of the key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// LOW: the memory of a failure used Date.now(), so a clock stepped back kept a readable key refused until the clock caught up.
test("the failure memory does not follow the wall clock: after a clock is stepped back, a readable key is read again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  const realNow = Date.now;
  try {
    const key = ensureKey(dir);
    assert.throws(() => keyBusy(keyPath(dir), () => "EACCES", () => loadKey(dir), { remember: true }), KeyFileUnreadableError);
    Date.now = () => realNow() - 3_600_000; // the clock is moved back one hour
    await new Promise((r) => setTimeout(r, 1100)); // past the one-second memory
    assert.ok(loadKey(dir)?.equals(key), "the key is still refused");
  } finally {
    Date.now = realNow;
    rmSync(dir, { recursive: true, force: true });
  }
});

// LOW: the short-key error sent people to `monomem encrypt disable --wipe`, which does not exist.
test("a key file of the wrong size says what really exists to recover, never a command that does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  try {
    writeFileSync(keyPath(dir), randomBytes(16), { mode: 0o600 });
    assert.throws(() => loadKey(dir), (e: unknown) => {
      const m = (e as Error).message;
      assert.doesNotMatch(m, /--wipe/);
      assert.match(m, /is 16 bytes, expected 32/);
      assert.match(m, /monomem backup restore/);
      assert.match(m, /Do not make a new key/);
      return true;
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// LOW: putting back a key stranded by an interrupted `encrypt disable` used renameSync, so it replaced a key file that had
// appeared since the store looked.
test("putting back a stranded key never replaces a key file that appeared after the store looked", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  try {
    ensureKey(dir);
    const s = new Store(join(dir, "state.db"));
    s.create({ namespace: "work", title: "t", body: "sealed body" });
    s.close();
    const gone = stoppedPid();
    const aside = `${keyPath(dir)}.disabling-${gone}`;
    renameSync(keyPath(dir), aside); // stranded by a `disable` that stopped
    const appeared = randomBytes(32); // a key file put in place since the store looked (a fake, throwaway key)
    writeFileSync(keyPath(dir), appeared, { mode: 0o600 });
    const store = keyBusy(keyPath(dir), (n) => (n === 1 ? "ENOENT" : false), () => new Store(join(dir, "state.db")));
    store.close();
    assert.ok(readFileSync(keyPath(dir)).equals(appeared), "the key file that appeared was replaced");
    assert.ok(existsSync(aside), "the stranded copy was lost");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- 1.14.0 review, round 3 ---------------------------------------------------------------------------------------------

const cliRun = (dir: string, args: string[]) => {
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const r = spawnSync(process.execPath, ["--no-warnings", cli, ...args], { env: { ...process.env, MONOMEM_HOME: dir, HOME: dir, MONOMEM_DB_PATH: join(dir, "state.db") }, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
};

// LOW: the "no copy of the key left" steps did not work for a damaged key file or a link to nothing: every command still
// failed on the same file. Moving it aside comes first, and "titles and tags still can be read" is only for a missing key.
test("no copy of the key left: a damaged key file or a link is moved aside first; titles and tags are named only for a missing key", () => {
  const p = join(tmpdir(), "k", ".key");
  const link = new KeyFileUnreadableError(p, DANGLING_LINK).advice;
  assert.match(link, /first move the link aside: nothing opens while it is there/);
  assert.doesNotMatch(link, /titles and tags/);
  assert.match(missingKeyAdvice(p), /titles and tags still can/);
  assert.doesNotMatch(missingKeyAdvice(p), /move .* aside: nothing opens/);
});

test("a damaged key file with no copy left: the steps work in their order (move it aside, then restore a backup from before encryption)", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  const db = join(dir, "state.db");
  try {
    const s = new Store(db);
    const id = s.create({ namespace: "work", title: "t", body: "plain body" }).id;
    backupStore(s, db, join(dir, "bk"), {}); // made before encryption was on
    s.close();
    const s2 = new Store(db);
    s2.encryptAll(ensureKey(dir)); // a fake, throwaway key
    s2.close();
    writeFileSync(keyPath(dir), randomBytes(16)); // the key file is damaged, and no copy of the key is left
    assert.throws(() => loadKey(dir), (e: unknown) => {
      assert.match((e as Error).message, /first move the damaged key file aside: nothing opens while it is there\. Then put back a database backup made before encryption was on \(monomem backup restore <folder>\)/);
      assert.doesNotMatch((e as Error).message, /titles and tags/);
      return true;
    });
    renameSync(keyPath(dir), join(dir, "damaged-key-aside")); // step 1
    const r = cliRun(dir, ["backup", "restore", join(dir, "bk"), "--yes"]); // step 2
    assert.equal(r.status, 0, r.out);
    const back = new Store(db);
    try {
      assert.equal(back.read(id)?.body, "plain body");
    } finally {
      back.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// OPTIONAL: the sweep removed any "<key>.tmp-*" file not owned by a running process, also names with no process id and
// process id 0. Only the exact names a key creation writes are removed, and only files.
test("the sweep removes only the exact temp names a key creation writes, as files of a stopped process (or this one)", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-busy-"));
  try {
    ensureKey(dir);
    const gone = stoppedPid();
    const kp = keyPath(dir);
    // Windows and macOS folders usually ignore case: there ".tmp-<pid>-0A1B2C3D" is the same file as the lowercase name
    // that is removed, so the upper-case name is only checked where case counts.
    writeFileSync(join(dir, "case-probe"), "");
    const caseCounts = !existsSync(join(dir, "CASE-PROBE"));
    rmSync(join(dir, "case-probe"));
    const removed = [`${gone}-0a1b2c3d`, `${gone}`, `${process.pid}-0a1b2c3d`];
    const kept = [
      `${process.ppid}-0a1b2c3d`,
      "backup-copy",
      "0",
      "0-0a1b2c3d",
      `${gone}-cccc`,
      `${gone}-0a1b2c3g`,
      ...(caseCounts ? [`${gone}-0A1B2C3D`] : []),
      `${gone}-0a1b2c3d.bak`,
      "",
    ];
    for (const n of [...removed, ...kept]) writeFileSync(`${kp}.tmp-${n}`, "x");
    mkdirSync(`${kp}.tmp-${gone}-1a2b3c4d`); // a folder with a temp name
    const { waits } = countWaits(() => sweepKeyTemps(kp));
    for (const n of removed) assert.ok(!existsSync(`${kp}.tmp-${n}`), `left: .tmp-${n}`);
    for (const n of kept) assert.ok(existsSync(`${kp}.tmp-${n}`), `removed: .tmp-${n}`);
    assert.ok(existsSync(`${kp}.tmp-${gone}-1a2b3c4d`), "a folder was removed");
    assert.ok(existsSync(kp), "the key itself was removed");
    assert.deepEqual(waits, [], "the sweep waited (it tried to remove something it cannot)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
