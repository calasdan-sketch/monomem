// The flood guard's count rides in the write's own transaction (store/flood-count.ts): an agent's write takes the write lock
// once, not twice (count, then note), and a refused attempt still counts.
import "./setup-env.js";
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { Store } from "../src/store.js";
import { setProcessWriter } from "../src/actor.js";
import { QuarantinedError, StaleWriteError, WriterPausedError } from "../src/errors.js";
import { slow } from "./setup-env.js";

/** Counts the write transactions this store opens (beginWrite: each one is one wait for the write lock). */
function lockCounter(s: Store): () => number {
  let n = 0;
  const begin = s.beginWrite.bind(s);
  s.beginWrite = () => {
    n++;
    begin();
  };
  return () => n;
}
const counted = (s: Store, w = "stdio:bot"): number => Number((s.db.prepare("SELECT COUNT(*) AS c FROM write_rate WHERE writer = ?").get(w) as { c: number }).c);

describe("flood count in the write's own transaction", () => {
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env.MONOMEM_FLOOD_WRITES_PER_HOUR;
    process.env.MONOMEM_FLOOD_WRITES_PER_HOUR = "500"; // setup-env turns the guard off
    setProcessWriter("stdio:bot");
  });
  afterEach(() => {
    process.env.MONOMEM_FLOOD_WRITES_PER_HOUR = prev;
    setProcessWriter("");
  });

  test("an agent's create and update each take the write lock once, and are counted", () => {
    const s = new Store(":memory:");
    const locks = lockCounter(s);
    const n = s.create({ title: "t", body: "b" });
    assert.equal(locks(), 1, "before: 2 (the count's own transaction, then the note's)");
    assert.equal(counted(s), 1);
    s.update(n.id, { body: "c" });
    assert.equal(locks(), 2);
    assert.equal(counted(s), 2);
    s.close();
  });

  test("a stale write is refused, its text rolled back, and the attempt still counted, under the same one lock", () => {
    const s = new Store(":memory:");
    const n = s.create({ title: "t", body: "b" });
    s.update(n.id, { body: "c" });
    const locks = lockCounter(s);
    const before = counted(s);
    assert.throws(() => s.update(n.id, { body: "stale" }, { ifRev: n.rev }), StaleWriteError);
    assert.equal(s.read(n.id)!.body, "c", "nothing of the refused write landed");
    assert.equal(counted(s), before + 1, "the refused attempt counts");
    assert.equal(locks(), 1);
    assert.equal(s.db.isTransaction, false);
    s.close();
  });

  test("a write held for review counts in the hold's own transaction (one lock)", () => {
    const s = new Store(":memory:");
    setProcessWriter("cli");
    s.setApproveFirst("held", true);
    setProcessWriter("stdio:bot");
    const locks = lockCounter(s);
    assert.throws(() => s.create({ title: "t", body: "b", namespace: "held" }), QuarantinedError);
    assert.equal(counted(s), 1);
    assert.equal(locks(), 1);
    s.close();
  });

  test("attempts refused before any lock count at once for the pause, and reach the table with the next write", () => {
    process.env.MONOMEM_FLOOD_WRITES_PER_HOUR = "3";
    const s = new Store(":memory:");
    for (let i = 0; i < 3; i++) assert.throws(() => s.create({ title: "  " }), /title is required/);
    assert.equal(counted(s), 0, "no lock taken for a refusal decided before it");
    assert.throws(() => s.create({ title: "fourth" }), WriterPausedError, "three refused attempts in the hour: paused");
    setProcessWriter("cli");
    s.create({ title: "the operator's note" });
    assert.equal(counted(s), 3, "the waiting attempts went in with the next write");
    s.close();
  });

  test("a write refused by a fault inside the transaction rolls back everything but the count", () => {
    const s = new Store(":memory:");
    s.create({ title: "warm" });
    const before = counted(s);
    assert.throws(() => s.transaction(() => {
      s.db.prepare("INSERT INTO write_rate (writer, at) VALUES ('not-kept', '2000-01-01')").run();
      throw new Error("boom");
    }));
    assert.equal(counted(s, "not-kept"), 0);
    assert.equal(counted(s), before);
    s.close();
  });
});

/** A child that commits every ~60 ms for `ms` and never leaves the lock free in between (COMMIT + BEGIN in one exec). */
function crowd(file: string, ms: number): ChildProcess {
  return spawn(process.execPath, ["-e", `
    const { DatabaseSync } = require("node:sqlite");
    const d = new DatabaseSync(process.argv[1]); d.exec("PRAGMA busy_timeout=5000");
    const end = Date.now() + ${ms};
    d.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS crowd_x(v); INSERT INTO crowd_x VALUES (1)"); console.log("held");
    while (Date.now() < end) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60); d.exec("COMMIT; BEGIN IMMEDIATE; INSERT INTO crowd_x VALUES (1)"); }
    d.exec("COMMIT");`, file], { stdio: ["ignore", "pipe", "inherit"] });
}

test("an agent write against a crowd is counted and lands with one lock wait", async () => {
  const prev = process.env.MONOMEM_FLOOD_WRITES_PER_HOUR;
  process.env.MONOMEM_FLOOD_WRITES_PER_HOUR = "500";
  const dir = mkdtempSync(join(tmpdir(), "mm-fc-"));
  const file = join(dir, "state.db");
  // The wait is how long the store lets a lock go with NO commit before it calls the lock stuck. On a loaded Windows runner
  // the crowd process itself was starved for over a second while holding the lock (CI, Node 24), so give that the same
  // slow() room as every other wall-clock bound. The point of the test (one lock wait, the attempt counted) is unchanged.
  const s = new Store(file, { busyTimeoutMs: slow(1000), bodyIndex: "off" } as ConstructorParameters<typeof Store>[1]);
  setProcessWriter("stdio:bot");
  const holder = crowd(file, 1500);
  try {
    await new Promise((r) => holder.stdout!.once("data", r));
    const locks = lockCounter(s);
    const t0 = performance.now();
    s.create({ title: "after the crowd", body: "x" });
    assert.equal(locks(), 1);
    assert.equal(counted(s), 1);
    assert.ok(performance.now() - t0 < slow(5000));
  } finally {
    process.env.MONOMEM_FLOOD_WRITES_PER_HOUR = prev;
    setProcessWriter("");
    await new Promise((r) => holder.once("close", r));
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
