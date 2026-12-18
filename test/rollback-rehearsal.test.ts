// Reddit feedback 2026-12: (1) a rollback plan says who else read the notes it undoes; (2) `rollback --rehearse` proves the
// undo on a copy, and leaves the real store alone.
import "./setup-env.js";
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.js";
import { actorStore, setProcessWriter } from "../src/actor.js";
import { rollbackPreview } from "../src/rollback.js";
import { rehearseOn, renderRehearsal, runRehearsal } from "../src/rollback-rehearsal.js";
import { recordNoteReads } from "../src/store/note-reads.js";
import type { Caller } from "../src/supersede.js";

const as = <T>(label: string, fn: () => T): T => actorStore.run({ label, authed: true }, fn);
const ADMIN: Caller = { scope: "admin" };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
afterEach(() => setProcessWriter(""));

test("a rollback plan lists other apps that read the notes since then, not the writer itself and not earlier reads", async () => {
  const store = new Store(":memory:");
  try {
    const note = as("claude-code", () => store.create({ title: "deploy target", body: "fly.io" }));
    recordNoteReads(store.captureDb(), new Date().toISOString(), "early-reader", "memory_read", [note.id]);
    await tick();
    const since = new Date().toISOString();
    await tick();
    as("codex", () => store.update(note.id, { body: "render.com" }));
    const made = as("codex", () => store.create({ title: "hosting bill", body: "render.com costs more" }));
    const at = new Date().toISOString();
    recordNoteReads(store.captureDb(), at, "cursor", "memory_search", [note.id, made.id]);
    recordNoteReads(store.captureDb(), at, "codex", "memory_read", [made.id]);

    setProcessWriter("cli");
    const plan = rollbackPreview(store, ADMIN, { writer: "codex", since });
    assert.deepEqual(plan.read_by, [{ reader: "cursor", notes: [note.id, made.id].sort((a, b) => a - b), last_at: at, sessions: [] }]);
    assert.match(plan.warning, /Read by 1 other app\(s\) since then/);
    assert.match(plan.warning, /cursor: notes /);
    assert.doesNotMatch(plan.warning, /early-reader/);
  } finally {
    store.close();
  }
});

test("a rollback plan says so when no other app is recorded reading the notes", async () => {
  const store = new Store(":memory:");
  try {
    const since = new Date().toISOString();
    await tick();
    as("codex", () => store.create({ title: "x", body: "y" }));
    setProcessWriter("cli");
    const plan = rollbackPreview(store, ADMIN, { writer: "codex", since });
    assert.deepEqual(plan.read_by, []);
    assert.match(plan.warning, /Read by: (no other app is recorded|unknown)/);
  } finally {
    store.close();
  }
});

test("the rehearsal watches the bad write land, rolls it back and finds the first text again", async () => {
  const store = new Store(":memory:");
  try {
    setProcessWriter("cli");
    const steps = await rehearseOn(store);
    assert.deepEqual(steps.filter((s) => !s.ok), []);
    assert.equal(steps.length, 7);
    assert.match(renderRehearsal({ ok: true, steps, ran_on: "a copy of your store" }), /The undo worked here/);
  } finally {
    store.close();
  }
});

test("rollback --rehearse runs on a copy: the real store keeps its notes and gains none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "monomem-rehearse-"));
  const dbPath = join(dir, "state.db");
  try {
    const real = new Store(dbPath);
    as("claude-code", () => real.create({ title: "keep me", body: "untouched" }));
    const before = real.countAll();
    real.close();

    setProcessWriter("cli");
    const report = await runRehearsal(dbPath);
    assert.equal(report.ok, true, JSON.stringify(report.steps));

    const after = new Store(dbPath);
    try {
      assert.equal(after.countAll(), before);
      assert.equal(after.list({ namespace: "rollback-rehearsal" }).total, 0);
    } finally {
      after.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  }
});
