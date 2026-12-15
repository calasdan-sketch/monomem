// Round 3, 01-F4 / 01-F3: a write that ends "busy" is retried with jitter; a first open after a hard kill retries a disk I/O error.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { beginImmediate, busyBudgetMs } from "../src/store/write-lock.js";
import { slow } from "./setup-env.js";
import { openDatabase, OPEN_IOERR_MESSAGE } from "../src/store/open-retry.js";

function twoConnections(busyMs: number): { a: DatabaseSync; b: DatabaseSync; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "mm-retry-"));
  const open = (): DatabaseSync => {
    const d = new DatabaseSync(join(dir, "t.db"));
    d.exec(`PRAGMA busy_timeout = ${busyMs}; PRAGMA journal_mode = WAL;`);
    return d;
  };
  const a = open();
  const b = open();
  return { a, b, done: () => { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test("a short wait still fails at once (hooks must not stall)", () => {
  const { a, b, done } = twoConnections(250);
  a.exec("BEGIN IMMEDIATE");
  const t0 = Date.now();
  assert.throws(() => beginImmediate(b), /locked|busy/i);
  assert.ok(Date.now() - t0 < slow(1500));
  a.exec("ROLLBACK");
  done();
});

test("a lock nobody ever commits is refused after one wait, with no retry (stuck, not crowded)", () => {
  const { a, b, done } = twoConnections(1000);
  a.exec("BEGIN IMMEDIATE");
  const t0 = Date.now();
  assert.throws(() => beginImmediate(b, 20_000), /locked|busy/i);
  const took = Date.now() - t0;
  assert.ok(took < slow(3500), `gave up at once (took ${took} ms)`);
  a.exec("ROLLBACK");
  done();
});

/**
 * A child that commits a few times fast, then holds the write lock for `holdMs`, then commits and ends. COMMIT and the next
 * BEGIN IMMEDIATE go to SQLite as one exec, so the waiter cannot slip in between the fast commits (Windows and macOS did).
 */
function crowdThenStall(file: string, holdMs: number) {
  return spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    const d = new DatabaseSync(process.argv[1]); d.exec("PRAGMA busy_timeout=1000");
    d.exec("BEGIN IMMEDIATE; INSERT INTO x VALUES (1)"); console.log("held");
    for (let i = 0; i < 3; i++) { nap(100); d.exec("COMMIT; BEGIN IMMEDIATE; INSERT INTO x VALUES (1)"); }
    nap(${holdMs}); d.exec("COMMIT");`, file], { stdio: ["ignore", "pipe", "inherit"] });
}
function crowdDb(): { dir: string; file: string; b: DatabaseSync } {
  const dir = mkdtempSync(join(tmpdir(), "mm-retry2-"));
  const file = join(dir, "t.db");
  const b = new DatabaseSync(file);
  b.exec("PRAGMA busy_timeout = 1000; PRAGMA journal_mode = WAL; CREATE TABLE x(v)");
  return { dir, file, b };
}

// 31-M10 used to say "a write refused once is retried and succeeds": its holder committed, then stalled 1.5 s, longer than the
// 1 s wait, and the retry waited a second time. That second wait was the bug (a stuck lock waited twice: 40 s for the CLI's
// 20 s). What it protects is that a crowd's commits followed by a SHORT stall do not refuse the write; that is kept here, and
// a stall longer than a whole wait is now refused after that one wait.
test("31-M10: a crowd that commits and then stalls for less than one wait lets the write in, and with retries off it is still refused", async () => {
  const { dir, file, b } = crowdDb();
  const holder = crowdThenStall(file, 600);
  await new Promise((r) => holder.stdout.once("data", r));
  let retries = 0;
  beginImmediate(b, 6000, { onRetry: () => retries++ }); // the commits and then a 600 ms stall: inside one progress-aware wait
  assert.equal(b.isTransaction, true);
  assert.equal(retries, 0, "one wait rode it out; nothing to retry");
  b.exec("ROLLBACK");
  await new Promise((r) => holder.once("close", r));
  // A stall longer than the wait with retries off: the refusal reaches the caller.
  const again = crowdThenStall(file, 2500);
  await new Promise((r) => again.stdout.once("data", r));
  let none = 0;
  assert.throws(() => beginImmediate(b, 0, { onRetry: () => none++ }), /locked|busy/i);
  assert.equal(none, 0, "no retry with a zero budget");
  await new Promise((r) => again.once("close", r));
  b.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a stall after earlier commits is stuck: refused after ONE wait, not retried for a second (the budget is not the limit)", async () => {
  const { dir, file, b } = crowdDb();
  const holder = crowdThenStall(file, 4000);
  await new Promise((r) => holder.stdout.once("data", r));
  let retries = 0;
  const t0 = performance.now();
  assert.throws(() => beginImmediate(b, 20_000, { onRetry: () => retries++ }), /locked|busy/i);
  const took = performance.now() - t0;
  holder.kill("SIGKILL");
  await new Promise((r) => holder.once("close", r));
  b.close();
  rmSync(dir, { recursive: true, force: true });
  assert.equal(retries, 0, "before the fix: the earlier commits counted as progress and a second whole wait followed");
  // ~0.3 s of commits + one 1 s wait; before the fix ~2.3 s (two waits).
  assert.ok(took < slow(2000), `refused after one wait (took ${Math.round(took)} ms)`);
});

/** A scripted clock: call i returns at[i] (the last value after), running before[i] first. Makes the retry rule deterministic. */
function scriptedClock(at: number[], before: Record<number, () => void> = {}): () => number {
  let i = 0;
  return () => {
    const k = i++;
    before[k]?.();
    return at[Math.min(k, at.length - 1)];
  };
}

test("the retry rule: only a commit after the attempt's last look is retried; a commit earlier in the attempt is not", () => {
  const { dir, b } = crowdDb();
  const a = new DatabaseSync(join(dir, "t.db"));
  a.exec("PRAGMA busy_timeout = 0");
  const commitAndHold = (): void => a.exec("COMMIT; BEGIN IMMEDIATE; INSERT INTO x VALUES (1)");
  try {
    // Clock calls: 0 = beginImmediate's start, 1 = the attempt's cap, 2 = the attempt's start, then one per 250 ms slice, then
    // the outer check. Budget 10 s, busy_timeout 1 s.
    a.exec("BEGIN IMMEDIATE; INSERT INTO x VALUES (1)");
    // (1) a commit during the attempt (slice 1), then a whole wait without one: stuck, refused, no retry.
    let retries = 0;
    assert.throws(() => beginImmediate(b, 10_000, { now: scriptedClock([0, 0, 0, 500, 1600, 1600, 1600, 1700, 9999], { 3: commitAndHold }), onRetry: () => retries++ }), /locked|busy/i);
    assert.equal(retries, 0, "an earlier commit is not progress after the stall (before the fix: retried)");
    // (2) a commit right after the attempt gave up (before the outer check): the lock moved again, so one retry.
    retries = 0;
    assert.throws(() => beginImmediate(b, 10_000, { now: scriptedClock([0, 0, 0, 1200, 1200, 1200, 1200, 1200, 2500, 2500, 99_999], { 4: commitAndHold }), onRetry: () => retries++ }), /locked|busy/i);
    assert.equal(retries, 1);
    a.exec("ROLLBACK");
  } finally {
    a.close();
    b.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("31-H4: the budget covers the waits themselves: a crowd that never stops is refused within the budget, not 3 waits later", async () => {
  const { dir, file, b } = crowdDb();
  const holder = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const d = new DatabaseSync(process.argv[1]); d.exec("PRAGMA busy_timeout=1000");
    const end = Date.now() + 9000;
    d.exec("BEGIN IMMEDIATE; INSERT INTO x VALUES (1)"); console.log("held");
    // COMMIT and the next BEGIN IMMEDIATE go to SQLite as ONE exec: no JS runs between them, so the lock is never free while this process
    // is descheduled (the gap a loaded runner used to stretch until a waiter slipped in). The commit still happens, so data_version moves.
    while (Date.now() < end) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60); d.exec("COMMIT; BEGIN IMMEDIATE; INSERT INTO x VALUES (1)"); }`, file], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => holder.stdout.once("data", r));
  const t0 = performance.now();
  assert.throws(() => beginImmediate(b, 1500), /locked|busy/i, "a crowd that never stops is refused");
  const took = performance.now() - t0;
  holder.kill("SIGKILL");
  await new Promise((r) => holder.once("close", r));
  b.close();
  rmSync(dir, { recursive: true, force: true });
  assert.ok(took < slow(2800), `refused within the budget (took ${Math.round(took)} ms; before the fix: up to 3 busy timeouts)`);
});

test("31-H4b: a crowd with a release gap lets a waiter in (the gap is the holder's, so the test controls it)", async () => {
  const { dir, file, b } = crowdDb();
  // Commit, announce the gap, stay out of the lock for 3 s, only then take it again.
  const holder = spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const d = new DatabaseSync(process.argv[1]); d.exec("PRAGMA busy_timeout=1000");
    d.exec("BEGIN IMMEDIATE; INSERT INTO x VALUES (1); COMMIT"); console.log("gap");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);`, file], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((r) => holder.stdout.once("data", r));
  beginImmediate(b, 1500);
  assert.equal(b.isTransaction, true, "the waiter got the lock in the gap");
  b.exec("ROLLBACK");
  holder.kill("SIGKILL");
  await new Promise((r) => holder.once("close", r));
  b.close();
  rmSync(dir, { recursive: true, force: true });
});

test("MONOMEM_BUSY_RETRY_MS: default, valid, zero, and nonsense", () => {
  assert.equal(busyBudgetMs({}), 60_000);
  assert.equal(busyBudgetMs({ MONOMEM_BUSY_RETRY_MS: "25000" }), 25_000);
  assert.equal(busyBudgetMs({ MONOMEM_BUSY_RETRY_MS: "0" }), 0);
  assert.equal(busyBudgetMs({ MONOMEM_BUSY_RETRY_MS: "-5" }), 60_000);
  assert.equal(busyBudgetMs({ MONOMEM_BUSY_RETRY_MS: "soon" }), 60_000);
  assert.equal(busyBudgetMs({ MONOMEM_BUSY_RETRY_MS: "99999999" }), 600_000);
});

test("open retries a disk I/O error and then succeeds", () => {
  let tries = 0;
  const sleeps: number[] = [];
  const db = openDatabase("x.db", () => {
    if (++tries < 3) throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
    return new DatabaseSync(":memory:");
  }, (ms) => sleeps.push(ms));
  assert.equal(tries, 3);
  assert.equal(sleeps.length, 2);
  db.close();
});

test("open retries a locked first open (the WAL switch on a new folder), then gives the error up", () => {
  let tries = 0;
  const locked = (): never => { tries++; throw Object.assign(new Error("database is locked"), { errcode: 5 }); };
  assert.throws(() => openDatabase("x.db", locked, () => {}), /database is locked/);
  assert.equal(tries, 8);
});

test("open gives a plain message when the disk I/O error never clears, and does not retry other errors", () => {
  assert.throws(() => openDatabase("x.db", () => { throw Object.assign(new Error("disk I/O error"), { errcode: 10 }); }, () => {}), (e: Error) => e.message === OPEN_IOERR_MESSAGE);
  let calls = 0;
  assert.throws(() => openDatabase("x.db", () => { calls++; throw new Error("file is not a database"); }, () => {}), /not a database/);
  assert.equal(calls, 1);
});

test("8 processes starting on one new empty folder all open it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mm-open8-"));
  const script = `const { Store } = await import(process.argv[1]); const s = new Store(process.argv[2] + "/state.db"); s.create({ title: "t" + process.pid, body: "b" }); s.close(); console.log("ok");`;
  const storeUrl = new URL("../src/store.js", import.meta.url).href;
  const runs = Array.from({ length: 8 }, () => new Promise<string>((done) => {
    let out = "";
    const c = spawn(process.execPath, ["--input-type=module", "-e", script, storeUrl, dir], { env: { ...process.env, MONOMEM_HOME: dir, ONEMEMORY_HOME: dir }, stdio: ["ignore", "pipe", "ignore"] });
    c.stdout.on("data", (d) => (out += d));
    c.on("close", () => done(out.trim()));
  }));
  assert.deepEqual(await Promise.all(runs), Array(8).fill("ok"));
  rmSync(dir, { recursive: true, force: true });
});
