// Write-path lock waits (concurrency audit 2026-12): every lock a write takes must use the progress-aware wait, and a server
// write must not hold the event loop longer than its one short lock wait.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { Store } from "../src/store.js";
import { setProcessWriter } from "../src/actor.js";
import { serverBusyBudgetMs, SERVER_BUSY_TIMEOUT_MS } from "../src/db-problem.js";
import { setBusyBudget } from "../src/store/write-lock.js";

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

function freshStore(busyTimeoutMs: number, extra: Record<string, unknown> = {}): { dir: string; file: string; store: Store } {
  const dir = mkdtempSync(join(tmpdir(), "mm-wpl-"));
  const file = join(dir, "state.db");
  const store = new Store(file, { busyTimeoutMs, bodyIndex: "off", ...extra } as ConstructorParameters<typeof Store>[1]);
  return { dir, file, store };
}

test("an agent's create rides out a crowd that keeps committing (the flood counter's write waits like the note's)", async () => {
  const prevFlood = process.env.MONOMEM_FLOOD_WRITES_PER_HOUR;
  process.env.MONOMEM_FLOOD_WRITES_PER_HOUR = "500"; // the product default; setup-env turns the guard off for every other test
  const { dir, file, store } = freshStore(1000);
  setProcessWriter("stdio:agent-a"); // a flood-guard subject, like every stdio MCP agent
  const holder = crowd(file, 2500);
  try {
    await new Promise((r) => holder.stdout!.once("data", r));
    const t0 = performance.now();
    const note = store.create({ title: "lands after the crowd", body: "x" }); // before the fix: "database is locked" at ~1 s
    assert.ok(note.id > 0);
    assert.ok(performance.now() - t0 > 900, "it really waited through the crowd");
  } finally {
    if (prevFlood === undefined) delete process.env.MONOMEM_FLOOD_WRITES_PER_HOUR;
    else process.env.MONOMEM_FLOOD_WRITES_PER_HOUR = prevFlood;
    setProcessWriter("");
    await new Promise((r) => holder.once("close", r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a server store (busyBudgetMs = its wait) refuses within ONE wait even while others keep committing", async () => {
  const { dir, file, store } = freshStore(1000);
  setBusyBudget(store.db, 0);
  const holder = crowd(file, 5000);
  try {
    await new Promise((r) => holder.stdout!.once("data", r));
    const t0 = performance.now();
    assert.throws(() => store.create({ title: "refused", body: "x" }), /locked|busy/i);
    const took = performance.now() - t0;
    assert.ok(took < 2500, `refused within one wait, not after the crowd's 5 s (took ${Math.round(took)} ms)`);
  } finally {
    holder.kill("SIGKILL");
    await new Promise((r) => holder.once("close", r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("serverBusyBudgetMs: one server wait by default, MONOMEM_BUSY_RETRY_MS when the operator set it", () => {
  assert.equal(serverBusyBudgetMs({}), SERVER_BUSY_TIMEOUT_MS);
  assert.equal(serverBusyBudgetMs({ MONOMEM_BUSY_RETRY_MS: "" }), SERVER_BUSY_TIMEOUT_MS);
  assert.equal(serverBusyBudgetMs({ MONOMEM_BUSY_RETRY_MS: "25000" }), 25_000);
  assert.equal(serverBusyBudgetMs({ MONOMEM_BUSY_RETRY_MS: "0" }), 0);
});
