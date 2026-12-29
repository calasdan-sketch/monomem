// 1.14.0 review, round 5. Only an open WITH the key wrote state.db.sealed, so an encrypted database copied or restored
// without its key never got one. The hook dropped the first event (it could read the store and saw sealed notes), but once
// the database could not be read, nothing said it was sealed and the next prompt was spooled in plain text. Now the marker
// is also written when sealed notes are seen with no key file: by the store when it refuses a write for that, and by the
// hook when it drops an event for that. Also, the hook's read-only look ran CREATE INDEX (which a read-only connection
// cannot run) before its SELECT, so a lock that blocks reads was waited out twice (about 1 s). It runs one SELECT now.
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureKey } from "../src/crypto.js";
import { Store } from "../src/store.js";
import { captureHook } from "../src/hook.js";
import { SPOOL_FILE } from "../src/capture.js";
import { sealedMarkerPath } from "../src/store/key-marks.js";

const PROMPT = "remember the deploy steps zorbquintavelle";

/** An encrypted store (a fake, throwaway key) with one sealed note, and its state.db copied alone into another folder. */
function copiedWithoutKey(): { dir: string; db: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), "om-sealed-copy-"));
  const from = join(root, "from");
  mkdirSync(from);
  ensureKey(from);
  const s = new Store(join(from, "state.db"));
  s.create({ namespace: "work", title: "t", body: "a sealed body" });
  s.close();
  const dir = join(root, "copy");
  mkdirSync(dir);
  copyFileSync(join(from, "state.db"), join(dir, "state.db")); // a restore without the key file looks the same
  return { dir, db: join(dir, "state.db"), done: () => rmSync(root, { recursive: true, force: true }) };
}

/** The database file is damaged: nothing can open it. (The review made it unreadable with chmod 000; root reads through that.) */
function damage(db: string): void {
  for (const f of [db + "-wal", db + "-shm"]) rmSync(f, { force: true });
  writeFileSync(db, "this is not a sqlite database".repeat(200));
}

/** Switch the file to a rollback journal (no WAL), where a lock held by another connection can block other writers or all readers. */
function rollbackJournal(db: string): void {
  const c = new DatabaseSync(db);
  c.exec("PRAGMA journal_mode = DELETE;");
  c.close();
}

async function hook(dir: string, db: string): Promise<{ r: string; said: string; spooled: string }> {
  const said: string[] = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((x: string) => (said.push(String(x)), true)) as typeof process.stderr.write;
  let r: string;
  try {
    r = await captureHook("user-prompt", { session_id: "s1", cwd: dir, prompt: PROMPT }, { dataDir: dir, dbPath: db, env: { MONOMEM_CAPTURE: "on" } });
  } finally {
    process.stderr.write = realWrite;
  }
  const spool = join(dir, SPOOL_FILE);
  return { r, said: said.join(""), spooled: existsSync(spool) ? readFileSync(spool, "utf8") : "" };
}

test("an encrypted database copied without its key: the first event writes the marker, so a later one is dropped when the database cannot be read", async () => {
  const w = copiedWithoutKey();
  try {
    assert.ok(!existsSync(sealedMarkerPath(w.db)), "the copy came with a marker");
    const first = await hook(w.dir, w.db);
    assert.equal(first.r, "dropped", first.said);
    assert.ok(existsSync(sealedMarkerPath(w.db)), "sealed notes were seen with no key file, and no marker was written");
    damage(w.db);
    const later = await hook(w.dir, w.db);
    assert.equal(later.r, "dropped", later.said);
    assert.match(later.said, /the store could not be read to see whether its notes are sealed, and the marker state\.db\.sealed beside it says its notes are sealed/);
    assert.ok(!later.spooled.includes("zorbquintavelle"), "the prompt was spooled unsealed");
  } finally {
    w.done();
  }
});

test("a store that refuses a write because its key file is missing writes the marker; a plain store with no key file gets none", () => {
  const w = copiedWithoutKey();
  try {
    const s = new Store(w.db);
    try {
      assert.throws(() => s.create({ namespace: "work", title: "t2", body: "another body" }), /refusing to write plaintext next to ciphertext/);
    } finally {
      s.close();
    }
    assert.ok(existsSync(sealedMarkerPath(w.db)), "the refused write wrote no marker");
    const plain = join(w.dir, "plain.db");
    const p = new Store(plain);
    p.create({ namespace: "work", title: "t", body: "a plain body" });
    p.close();
    assert.ok(!existsSync(sealedMarkerPath(plain)), "a plain store got the marker");
  } finally {
    w.done();
  }
});

// The store never gets to refuse the write here: another connection holds the write lock. The hook still sees sealed
// notes, in the open store or with its read-only look, and it writes the marker when it drops the event.
for (const [how, journal] of [
  ["the store opens, and the write waits for the lock", "wal"],
  ["the store cannot open (rollback journal), and the read-only look sees the notes", "rollback"],
] as const) {
  test(`a copy without its key while another connection writes: ${how}; the event is dropped and the marker written`, async () => {
    const w = copiedWithoutKey();
    if (journal === "rollback") rollbackJournal(w.db);
    const holder = new DatabaseSync(w.db);
    let h: Awaited<ReturnType<typeof hook>>;
    try {
      holder.exec("BEGIN IMMEDIATE");
      h = await hook(w.dir, w.db);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    try {
      assert.equal(h.r, "dropped", h.said);
      assert.match(h.said, /this store holds sealed notes and its key file is missing/);
      assert.ok(existsSync(sealedMarkerPath(w.db)), "the hook dropped the event for sealed notes and wrote no marker");
      assert.ok(!h.spooled.includes("zorbquintavelle"), "the prompt was spooled unsealed");
    } finally {
      w.done();
    }
  });
}

/** Every lock wait SQLite gave up on while `fn` ran: the statement, and the busy timeout its connection waited out. No clock. */
async function lockWaits(fn: () => Promise<void>): Promise<Array<{ sql: string; ms: number }>> {
  const waits: Array<{ sql: string; ms: number }> = [];
  const timeout = new WeakMap<DatabaseSync, number>();
  const proto = DatabaseSync.prototype;
  const { exec, prepare } = proto;
  const watched = <T>(db: DatabaseSync, sql: string, run: () => T): T => {
    try {
      return run();
    } catch (e) {
      if ((Number((e as { errcode?: unknown }).errcode) & 0xff) === 5) waits.push({ sql: sql.trim(), ms: timeout.get(db) ?? 0 });
      throw e;
    }
  };
  proto.exec = function (this: DatabaseSync, ...args: Parameters<typeof exec>) {
    const set = /PRAGMA busy_timeout = (\d+)/.exec(String(args[0]));
    if (set) timeout.set(this, Number(set[1]));
    return watched(this, String(args[0]), () => exec.apply(this, args));
  };
  proto.prepare = function (this: DatabaseSync, ...args: Parameters<typeof prepare>) {
    return watched(this, String(args[0]), () => prepare.apply(this, args));
  };
  try {
    await fn();
  } finally {
    proto.exec = exec;
    proto.prepare = prepare;
  }
  return waits;
}

test("under a lock that blocks reads, the hook's read-only look waits once (one SELECT), not twice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "om-sealed-look-"));
  const db = join(dir, "state.db");
  try {
    new Store(db).close(); // a plain store
    rollbackJournal(db);
    const holder = new DatabaseSync(db);
    let h: Awaited<ReturnType<typeof hook>> | undefined;
    let waits: Array<{ sql: string; ms: number }>;
    try {
      holder.exec("BEGIN EXCLUSIVE"); // with a rollback journal, nobody else can read until it ends
      waits = await lockWaits(async () => {
        h = await hook(dir, db);
      });
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    const look = waits.filter((x) => /body_enc/.test(x.sql));
    assert.deepEqual(look.map((x) => x.ms), [500], `the look waited out the lock ${look.length} time(s): ${JSON.stringify(look)}`);
    assert.match(look[0].sql, /^SELECT /);
    assert.equal(h?.r, "spooled", h?.said); // a plain store, and nothing says it is sealed: kept for later, as before
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
