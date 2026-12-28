// Unreleased: every signed runner result says plainly whether the command ran, for a phone to read without parsing words.
// `ran`: "yes" (it ran to its end), "no" (it did not, and this command id never will on this PC), "maybe" (anything else:
// it may have run part way, or before a restart, or may still run once). `resend_after`: when a new command would no
// longer be refused for the same reason. A result never says "no" while a copy of the same command id could still run.
// Every field a result had before is still there.
import "./setup-env.js";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type NoteRecord } from "../src/store.js";
import { FUTURE_SKEW_MS, Ledger, RUNNER, buildCommand, processNote, signCommand, validitySpanMs, type Allowlist, type CommandEnvelope } from "../src/runner.js";

const SECRET = "ran-test-secret";
let dir: string;
let store: Store;
let marker: string;
let allow: Allowlist;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-ran-"));
  store = new Store(":memory:");
  marker = join(dir, "runs.txt");
  const node = (code: string) => ({ file: process.execPath, args: ["-e", code] });
  allow = {
    tick: node(`require("fs").appendFileSync(${JSON.stringify(marker)}, "x\\n")`),
    boom: node("process.exit(2)"),
    slow: { ...node("setTimeout(() => {}, 5000)"), timeoutMs: 1000 },
    nap: node("setTimeout(() => {}, 600)"),
    missing: { file: join(dir, "no-such-program") },
    leak: node(`console.log("ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8")`), // a fake token shape: the result cannot be stored as is
  };
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

type Result = { status: string; ran?: string; resend_after?: string; reason?: string; exit_code?: number; stdout?: string; error?: string; actions?: unknown[] };
const runs = (): number => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);
const post = (c: CommandEnvelope): NoteRecord => store.create({ namespace: RUNNER.namespace, title: "cmd", body: JSON.stringify(c) });
const results = (cmdId: string): Result[] =>
  store
    .list({ namespace: RUNNER.resultsNamespace, limit: 200 })
    .notes.filter((n) => n.title === `result ${cmdId}`)
    .map((n) => JSON.parse(n.body) as Result)
    .reverse(); // oldest first
const last = (cmdId: string): Result => results(cmdId).at(-1)!;
function signedAt(issued: number | string, action = "tick"): CommandEnvelope {
  const at = typeof issued === "string" ? issued : new Date(issued).toISOString();
  const base = { cmd_id: `c-${Math.random().toString(36).slice(2)}`, action, params: {}, target: "", issued_at: at, nonce: "n" + Math.random() };
  return { v: 2, ...base, sig: signCommand(SECRET, base) };
}
const goodLedger = (p = join(dir, "seen.json"), max?: number): Ledger => {
  writeFileSync(p, JSON.stringify({ cmds: [], notes: [] }));
  return new Ledger(p, max);
};
const run = (c: CommandEnvelope, ledger = goodLedger(), now?: () => number) => processNote({ store, secret: SECRET, allow, ledger, ...(now ? { now } : {}) }, post(c));

describe("ran: the command was carried out", () => {
  test("ok: yes, with every field it had before", async () => {
    const c = buildCommand(SECRET, "tick", {});
    assert.equal(await run(c), "ok");
    const r = last(c.cmd_id);
    assert.deepEqual([r.status, r.ran, r.exit_code], ["ok", "yes", 0]);
    for (const k of ["cmd_id", "completed_at", "runner", "action", "stdout", "stderr", "duration_ms", "timed_out", "signal", "sig"]) assert.ok(k in r, `${k} kept`);
    assert.equal(r.resend_after, undefined);
  });

  test("failed with an exit code: yes (it ran, and ended badly)", async () => {
    const c = buildCommand(SECRET, "boom", {});
    await run(c);
    assert.deepEqual([last(c.cmd_id).status, last(c.cmd_id).ran, last(c.cmd_id).exit_code], ["failed", "yes", 2]);
  });

  test("the program could not be started: failed as before, ran no", async () => {
    const c = buildCommand(SECRET, "missing", {});
    await run(c);
    assert.deepEqual([last(c.cmd_id).status, last(c.cmd_id).ran], ["failed", "no"]);
  });

  test("the reserved __actions request: yes", async () => {
    const c = buildCommand(SECRET, "__actions", {});
    await run(c);
    const r = last(c.cmd_id);
    assert.deepEqual([r.status, r.ran], ["ok", "yes"]);
    assert.ok(Array.isArray(r.actions));
  });
});

describe("ran: maybe, where a run may have happened part way", () => {
  test("timed out: maybe", async () => {
    const c = buildCommand(SECRET, "slow", {});
    await run(c);
    assert.deepEqual([last(c.cmd_id).status, last(c.cmd_id).ran], ["timed_out", "maybe"]);
  });

  test("running (the note opened before the program starts, the last word if the PC dies): maybe", async () => {
    const c = buildCommand(SECRET, "nap", {});
    const done = run(c);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual([last(c.cmd_id).status, last(c.cmd_id).ran], ["running", "maybe"]);
    await done;
    assert.deepEqual([last(c.cmd_id).status, last(c.cmd_id).ran], ["ok", "yes"]);
  });

  test("a result that could not be stored keeps what it said about the run", async () => {
    const c = buildCommand(SECRET, "leak", {});
    await run(c);
    const r = last(c.cmd_id);
    assert.equal(r.status, "error");
    assert.match(String(r.error), /result could not be stored/);
    assert.equal(r.ran, "yes", "the program ran; only its note could not be stored");
  });

  test("a copy of a command id already handled: maybe (its first result decides)", async () => {
    const c = buildCommand(SECRET, "tick", {});
    const ledger = goodLedger();
    await run(c, ledger);
    assert.equal(await run(c, ledger), "rejected: replay");
    assert.deepEqual([last(c.cmd_id).status, last(c.cmd_id).ran], ["rejected", "maybe"]);
    assert.equal(runs(), 1);
  });
});

describe("ran: no, never while the same id could still run", () => {
  test("not allowed on this PC: no, and a copy is refused", async () => {
    const c = buildCommand(SECRET, "format-disk", {});
    const ledger = goodLedger();
    await run(c, ledger);
    assert.deepEqual([last(c.cmd_id).status, last(c.cmd_id).ran], ["refused", "no"]);
    assert.equal(await run(c, ledger), "rejected: replay");
  });

  test("stale, or with no valid time: no", async () => {
    const stale = signedAt(Date.now() - RUNNER.freshnessMs - 10_000);
    await run(stale);
    assert.deepEqual([last(stale.cmd_id).status, last(stale.cmd_id).ran], ["rejected", "no"]);
    const bad = signedAt("not a time");
    await run(bad);
    assert.deepEqual([last(bad.cmd_id).status, last(bad.cmd_id).ran], ["rejected", "no"]);
  });

  test("the record is full: no, with resend_after when an id makes room; a copy is refused", async () => {
    const t0 = Date.parse("2026-12-20T10:00:00.000Z");
    const ledger = goodLedger(join(dir, "seen.json"), 2);
    const first = signedAt(t0);
    await run(first, ledger, () => t0 + 1000);
    await run(signedAt(t0 + 2000), ledger, () => t0 + 3000);
    const full = signedAt(t0 + 4000);
    assert.match(await run(full, ledger, () => t0 + 5000), /^refused: the runner's replay record is full/);
    const r = last(full.cmd_id);
    // The refused id takes a slot too, so room comes when the SECOND id's time is up (before: the first's, one slot early).
    const room = t0 + 2000 + validitySpanMs();
    assert.deepEqual([r.status, r.ran, r.resend_after], ["refused", "no", new Date(room).toISOString()]);
    assert.equal(await run(full, ledger, () => t0 + 6000), "rejected: replay", "before: the id was not kept, so a copy could run later");
    assert.equal(runs(), 2);
    // Asked without sending (a refused command would take a slot itself): no room at the first id's end, room at resend_after.
    assert.equal(ledger.refusal(t0 + validitySpanMs(), t0 + validitySpanMs() + 1)?.code, "ledger-full", "at the first id's end there is still no room");
    assert.equal(ledger.refusal(room, room + 1), null);
    const onTime = signedAt(room);
    assert.equal(await run(onTime, ledger, () => room + 1), "ok", "at resend_after there is");
    assert.equal(runs(), 3);
  });
});

describe("ran: maybe where the runner cannot be sure, with resend_after", () => {
  test("dated ahead: maybe, resend_after when it can no longer run; a copy is refused while the record lasts", async () => {
    const t0 = Date.now();
    const ahead = signedAt(t0 + 600_000); // ten minutes ahead of this PC's clock
    const p = join(dir, "seen.json");
    const ledger = goodLedger(p);
    assert.equal(await run(ahead, ledger, () => t0), "rejected: issued_at is in the future");
    const r = last(ahead.cmd_id);
    assert.deepEqual([r.status, r.ran, r.resend_after], ["rejected", "maybe", new Date(t0 + 600_000 + validitySpanMs()).toISOString()]);
    assert.equal(await run(ahead, ledger, () => t0 + 600_000), "rejected: replay", "while the record lasts, a copy is refused");
    // Why not "no" (the verifier's case): the record is lost, the runner starts again a minute later, and once the
    // command's time comes, a copy runs. The lost-record rule only covers commands sent before the restart plus a minute.
    unlinkSync(p);
    const restarted = new Ledger(p, undefined, undefined, t0 + 60_000);
    assert.equal(await run(ahead, restarted, () => t0 + 600_000), "ok");
    assert.equal(runs(), 1);
    // More than a day ahead: not recorded at all (its id would be kept that long).
    const far = signedAt(t0 + 3 * 86_400_000);
    await run(far, ledger, () => t0);
    assert.equal(last(far.cmd_id).ran, "maybe");
    assert.equal(ledger.has(far.cmd_id), false);
  });

  test("refused after a lost record: maybe (it may have run just before the restart), resend after the start plus a minute", async () => {
    const t0 = Date.now();
    const lost = new Ledger(join(dir, "lost.json"), undefined, undefined, t0);
    const c = signedAt(t0 - 1000);
    await run(c, lost, () => t0 + 1000);
    const r = last(c.cmd_id);
    assert.deepEqual([r.status, r.ran, r.resend_after], ["refused", "maybe", new Date(t0 + FUTURE_SKEW_MS).toISOString()]);
  });

  test("refused because the record could not be saved: maybe (a restart could still run it once), resend after it can no longer run", async () => {
    const p = join(dir, "seen.json");
    const ledger = goodLedger(p);
    rmSync(p);
    mkdirSync(p); // the rename over the record fails
    const t0 = Date.now();
    const c = signedAt(t0);
    await run(c, ledger, () => t0 + 1000);
    const r = last(c.cmd_id);
    assert.deepEqual([r.status, r.ran, r.resend_after], ["refused", "maybe", new Date(t0 + validitySpanMs()).toISOString()]);
    assert.equal(runs(), 0);
  });
});
