// 1.13.0 (C): the runner's replay ledger. An executed command id is kept at least until the command can no longer verify
// (its issued time + the freshness window, plus a one-minute margin), whatever the count; when the cap would have to drop
// one that can still verify, new commands are refused in writing instead. And the store's result notes do NOT stop a re-run
// once the ledger is lost (the runner never reads them back; a token holder can delete them), so a runner that starts with
// its ledger missing or unreadable refuses, for one validity span, every command issued before its start plus one minute,
// and records the refused ids. A record that cannot be saved refuses the command, and a command task (fail closed), after
// trying a busy rename again for about a second; the refused id is kept. `npm run runner -- init` writes an empty record
// at setup, so a first start needs no wait. Number settings that are not whole numbers in range stop the runner at start.
import "./setup-env.js";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_ROOT } from "../src/config.js";
import { Store, type NoteRecord } from "../src/store.js";
import {
  FUTURE_SKEW_MS,
  Ledger,
  RUNNER,
  acquireLock,
  buildCommand,
  pollOnce,
  processNote,
  releaseLock,
  runnerNumbers,
  setLedgerRename,
  setLedgerWait,
  signCommand,
  validitySpanMs,
  verifyCommand,
  type Allowlist,
  type CommandEnvelope,
} from "../src/runner.js";
import { pollTasks } from "../src/runner-tasks.js";
import { runnerInit, writeFirstRecord } from "../src/runner-init.js";
import { approveTask, getTask, putTask } from "../src/tasks.js";

const SECRET = "ledger-test-secret";
const SPAN = (): number => validitySpanMs();

let dir: string;
let store: Store;
let marker: string;
let allow: Allowlist;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "runner-ledger-"));
  store = new Store(":memory:");
  marker = join(dir, "runs.txt");
  // Each run of `tick` appends one line: the count is how many times the command really ran.
  allow = { tick: { file: process.execPath, args: ["-e", `require("fs").appendFileSync(${JSON.stringify(marker)}, "x\\n")`] } };
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

const runs = (): number => (existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean).length : 0);
const post = (body: string): NoteRecord => store.create({ namespace: RUNNER.namespace, title: "cmd", body });
const resultsFor = (cmdId: string): Array<{ status: string; reason?: string }> =>
  store
    .list({ namespace: RUNNER.resultsNamespace, limit: 200 })
    .notes.filter((n) => n.title === `result ${cmdId}`)
    .map((n) => JSON.parse(n.body) as { status: string; reason?: string });
/** A signed command with a chosen issued time. */
function signedAt(issued: number, action = "tick"): CommandEnvelope {
  const base = { cmd_id: `c-${issued}-${Math.random().toString(36).slice(2)}`, action, params: {}, target: "", issued_at: new Date(issued).toISOString(), nonce: "n" + issued };
  return { v: 2, ...base, sig: signCommand(SECRET, base) };
}
/** A ledger file that reads fine (so no start-up guard), holding nothing. */
const goodLedger = (p: string, max?: number): Ledger => {
  writeFileSync(p, JSON.stringify({ cmds: [], notes: [] }));
  return new Ledger(p, max);
};

describe("C1 an executed id is kept until it can no longer verify, whatever the count", () => {
  test("the cap never drops an id that can still verify: the next command is refused in writing, and a replay stays refused", async () => {
    const ledger = goodLedger(join(dir, "seen.json"), 3);
    const sent = [0, 1, 2].map(() => buildCommand(SECRET, "tick", {}));
    for (const c of sent) assert.equal(await processNote({ store, secret: SECRET, allow, ledger }, post(JSON.stringify(c))), "ok");
    const fourth = buildCommand(SECRET, "tick", {});
    const verdict = await processNote({ store, secret: SECRET, allow, ledger }, post(JSON.stringify(fourth)));
    assert.match(verdict, /^refused: the runner's replay record is full: all 3 command ids it holds could still be replayed/);
    assert.equal(runs(), 3, "the fourth did not run");
    const [res] = resultsFor(fourth.cmd_id);
    assert.equal(res.status, "refused");
    assert.match(res.reason!, /it will not forget one\. The command was not run\. Send it again in a few minutes/);
    // Before this change the fourth ran and the oldest id was forgotten, so a copy of the first command ran again.
    const replay = await processNote({ store, secret: SECRET, allow, ledger }, post(JSON.stringify(sent[0])));
    assert.equal(replay, "rejected: replay");
    assert.equal(runs(), 3);
  });

  test("an id that can no longer verify makes room, oldest first; one that still can is kept", () => {
    const t0 = Date.parse("2026-12-20T10:00:00.000Z");
    const l = goodLedger(join(dir, "seen.json"), 3);
    l.add("a", t0, t0);
    l.add("b", t0 + 1000, t0 + 1000);
    l.add("c", t0 + 2000, t0 + 2000);
    assert.equal(l.refusal(t0 + 3000, t0 + 3000)?.code, "ledger-full");
    // Just past a's span: a is dropped, b and c (still inside theirs) are kept.
    const later = t0 + SPAN() + 1;
    assert.equal(l.refusal(later, later), null);
    l.add("d", later, later);
    assert.deepEqual(["a", "b", "c", "d"].map((x) => l.has(x)), [false, true, true, true]);
    // The span is the freshness window plus the future allowance.
    assert.equal(SPAN(), RUNNER.freshnessMs + FUTURE_SKEW_MS);
  });

  test("the task path can still record (it is single-use in the store): over the cap it keeps every id that can still verify", () => {
    const now = Date.now();
    const l = goodLedger(join(dir, "seen.json"), 2);
    for (const id of ["t1", "t2", "t3"]) l.add(id);
    assert.deepEqual(["t1", "t2", "t3"].map((x) => l.has(x)), [true, true, true]);
    assert.equal(l.refusal(now, now)?.code, "ledger-full", "a command note is refused meanwhile");
  });

  test("each id's issued time survives a restart; an older file without it keeps each id one full span", () => {
    const p = join(dir, "seen.json");
    const t0 = Date.now();
    goodLedger(p).add("kept", t0, t0);
    const file = JSON.parse(readFileSync(p, "utf8"));
    assert.deepEqual(file.cmds, ["kept"]);
    assert.deepEqual(file.issued, [t0], "the issued time is stored, not an end worked out with the settings of then");
    assert.equal("keep" in file, false);
    assert.equal(new Ledger(p).has("kept"), true);
    writeFileSync(p, JSON.stringify({ cmds: ["old"], notes: [3] }));
    const loadedAt = Date.now();
    const l = new Ledger(p, 1);
    assert.equal(l.guard(), null, "an older file reads fine: no start-up guard");
    assert.equal(l.refusal(loadedAt + SPAN() - 1000, loadedAt + SPAN() - 1000)?.code, "ledger-full", "kept a full span after loading");
    assert.equal(l.refusal(loadedAt + SPAN() + 1000, loadedAt + SPAN() + 1000), null);
  });

  test("when an id may go follows the freshness setting in force, not the one it was saved under", () => {
    const p = join(dir, "seen.json");
    const t0 = Date.parse("2026-12-20T10:00:00.000Z");
    const saved = RUNNER.freshnessMs;
    try {
      goodLedger(p, 1).add("a", t0, t0);
      const oldEnd = t0 + saved + FUTURE_SKEW_MS;
      RUNNER.freshnessMs = saved * 2; // raised after the id was saved: a copy of the command now verifies longer
      const reloaded = new Ledger(p, 1, undefined, t0 + 1000);
      assert.equal(reloaded.refusal(oldEnd + 1000, oldEnd + 1000)?.code, "ledger-full", "kept past the old end: a copy could still verify");
      assert.equal(verifyCommand(SECRET, JSON.stringify(signedAt(t0)), oldEnd + 1000).ok, true, "(it could)");
      const newEnd = t0 + saved * 2 + FUTURE_SKEW_MS;
      assert.equal(reloaded.refusal(newEnd + 1000, newEnd + 1000), null, "dropped once its end under the new setting is past");
      assert.equal(reloaded.has("a"), false);
    } finally {
      RUNNER.freshnessMs = saved;
    }
  });
});

describe("C2 a lost ledger cannot re-run a command", () => {
  test("first, the result note alone does not stop it: the runner never reads results back", async () => {
    const p = join(dir, "seen.json");
    const cmd = buildCommand(SECRET, "tick", {});
    post(JSON.stringify(cmd));
    await pollOnce({ store, secret: SECRET, allow, ledger: goodLedger(p) });
    assert.equal(runs(), 1);
    assert.equal(resultsFor(cmd.cmd_id)[0].status, "ok", "the result note is in the store");
    // A good, empty ledger again (as if the record were wiped but the file still readable): only the record decides.
    await pollOnce({ store, secret: SECRET, allow, ledger: goodLedger(p) });
    assert.equal(runs(), 2, "with no record of it, the same command runs again despite its result note");
  });

  for (const how of ["damaged", "missing"] as const) {
    test(`ledger ${how} at restart: the same command does not run again, nor a copy; one sent a minute after the start runs`, async () => {
      const p = join(dir, "seen.json");
      const t0 = Date.now();
      const cmd = signedAt(t0);
      post(JSON.stringify(cmd));
      await pollOnce({ store, secret: SECRET, allow, ledger: goodLedger(p), now: () => t0 + 1000 });
      assert.equal(runs(), 1);
      if (how === "damaged") writeFileSync(p, "{{{not json");
      else unlinkSync(p);
      const t1 = t0 + 5000; // the restart
      const restarted = new Ledger(p, undefined, undefined, t1);
      assert.deepEqual(restarted.guard(t1), { from: t1, until: t1 + SPAN() }, "the guard lasts one validity span");
      await pollOnce({ store, secret: SECRET, allow, ledger: restarted, now: () => t1 + 1000 });
      assert.equal(runs(), 1, "not run a second time");
      const second = resultsFor(cmd.cmd_id).find((r) => r.status !== "ok")!;
      assert.equal(second.status, "refused");
      assert.match(second.reason!, /record of the commands it has run was missing or unreadable when the runner started/);
      assert.match(second.reason!, /look for an earlier result for this command; otherwise send it again after /);
      assert.equal(restarted.wasRefused(cmd.cmd_id), true, "the refused id is recorded");
      // A copy posted later, while the command still verifies: refused as a replay of a refused id.
      post(JSON.stringify(cmd));
      await pollOnce({ store, secret: SECRET, allow, ledger: restarted, now: () => t1 + 70_000 });
      assert.equal(runs(), 1, "the copy does not run");
      assert.ok(resultsFor(cmd.cmd_id).some((r) => r.status === "rejected" && /was refused before, so it does not run: its first result says why, and when a new command may be sent/.test(r.reason!)));
      // Sent within the first minute after the start: refused too (a command that ran just before it can carry such a time).
      const early = signedAt(t1 + 30_000);
      post(JSON.stringify(early));
      await pollOnce({ store, secret: SECRET, allow, ledger: restarted, now: () => t1 + 70_000 });
      assert.equal(runs(), 1);
      assert.equal(resultsFor(early.cmd_id)[0].status, "refused");
      const fresh = signedAt(t1 + FUTURE_SKEW_MS + 1000);
      post(JSON.stringify(fresh));
      await pollOnce({ store, secret: SECRET, allow, ledger: restarted, now: () => t1 + FUTURE_SKEW_MS + 2000 });
      assert.equal(runs(), 2, "a command sent a minute after the restart runs");
      assert.equal(resultsFor(fresh.cmd_id)[0].status, "ok");
    });
  }

  test("a second restart inside the span keeps the guard; after one span it ends", () => {
    const p = join(dir, "seen.json");
    const t0 = Date.parse("2026-12-20T10:00:00.000Z");
    const first = new Ledger(p, undefined, undefined, t0); // no file: lost
    assert.deepEqual(first.guard(t0), { from: t0, until: t0 + SPAN() });
    assert.ok(existsSync(p), "the guard is written at once");
    const second = new Ledger(p, undefined, undefined, t0 + 30_000); // the file reads fine now, but the guard is still on
    assert.deepEqual(second.guard(t0 + 30_000), { from: t0, until: t0 + SPAN() });
    assert.equal(second.refusal(t0 - 1, t0 + 30_000)?.code, "ledger-lost", "sent before the first start");
    assert.equal(second.refusal(t0 + 10_000, t0 + 30_000)?.code, "ledger-lost", "sent in the minute after it");
    assert.equal(second.refusal(t0 + FUTURE_SKEW_MS + 1000, t0 + FUTURE_SKEW_MS + 5000), null, "sent more than a minute after it");
    assert.equal(second.guard(t0 + SPAN()), null);
    const third = new Ledger(p, undefined, undefined, t0 + SPAN() + 1);
    assert.equal(third.guard(t0 + SPAN() + 1), null);
    assert.equal(third.refusal(t0 - 1, t0 + SPAN() + 1), null, "the rule has ended (such a command is stale anyway)");
  });

  test("after a lost ledger, a command dated ahead of this PC's clock stays refused for the whole span, also once the clock passes its time; with a good ledger it runs", async () => {
    const t0 = Date.now();
    const ahead = signedAt(t0 + 20_000); // it could have run just before the restart, by a clock 20 s behind the signer's
    const lost = new Ledger(join(dir, "lost.json"), undefined, undefined, t0);
    const v = await processNote({ store, secret: SECRET, allow, ledger: lost, now: () => t0 + 1000 }, post(JSON.stringify(ahead)));
    assert.match(v, /^refused: this PC's record of the commands it has run was missing or unreadable when the runner started/);
    assert.equal(runs(), 0);
    // The clock passes the issued time and a copy is posted. Before this fix the guard let it through from the second minute on.
    assert.equal(await processNote({ store, secret: SECRET, allow, ledger: lost, now: () => t0 + 90_000 }, post(JSON.stringify(ahead))), "rejected: replay");
    // A different command with such a time, first seen later in the span: refused too.
    const other = signedAt(t0 + 50_000);
    const v2 = await processNote({ store, secret: SECRET, allow, ledger: lost, now: () => t0 + 200_000 }, post(JSON.stringify(other)));
    assert.match(v2, /^refused: this PC's record/);
    assert.equal(runs(), 0);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "lost.json"), "utf8")).refused, [ahead.cmd_id, other.cmd_id], "the refused ids are saved");
    const ok = await processNote({ store, secret: SECRET, allow, ledger: goodLedger(join(dir, "good.json")), now: () => t0 + 1000 }, post(JSON.stringify(signedAt(t0 + 20_000))));
    assert.equal(ok, "ok", "the 60 s allowance is unchanged otherwise");
    assert.equal(runs(), 1);
  });

  test("refused commands do not spend the flood budget", async () => {
    const p = join(dir, "seen.json");
    post(JSON.stringify(signedAt(Date.now() - 1000))); // sent just before this (lost-record) start
    await new Promise((r) => setTimeout(r, 5));
    const deps = { store, secret: SECRET, allow, ledger: new Ledger(p), recent: [] as number[] };
    await pollOnce(deps);
    assert.equal(runs(), 0);
    assert.equal(deps.recent.length, 0);
  });

  test("a guard written while the clock was ahead (it ends more than one span from now) starts again from now", () => {
    const p = join(dir, "seen.json");
    const t0 = Date.parse("2026-12-20T10:00:00.000Z");
    const day = 86_400_000;
    writeFileSync(p, JSON.stringify({ cmds: [], issued: [], notes: [], lost: { from: t0 + day, until: t0 + day + SPAN() } }));
    const l = new Ledger(p, undefined, undefined, t0);
    assert.deepEqual(l.guard(t0), { from: t0, until: t0 + SPAN() });
    assert.deepEqual(JSON.parse(readFileSync(p, "utf8")).lost, { from: t0, until: t0 + SPAN() }, "written back at once");
    // Kept as it was, it would have refused every command for a day.
    assert.equal(l.refusal(t0 + SPAN() + 1000, t0 + SPAN() + 1000), null);
  });
});

describe("C3 a record that cannot be saved refuses the command", () => {
  test("the save fails: nothing runs, a signed result says why and when to send it again; the id is kept as refused", async () => {
    const p = join(dir, "seen.json");
    const ledger = goodLedger(p);
    // Make the rename over the record fail: the record's path is now a folder.
    rmSync(p);
    mkdirSync(p);
    const t0 = Date.now();
    const cmd = signedAt(t0);
    const v = await processNote({ store, secret: SECRET, allow, ledger, now: () => t0 + 1000 }, post(JSON.stringify(cmd)));
    assert.match(v, /^refused: this PC could not save its record of the commands it has run \(E[A-Z]+\), so it did not run this command\./);
    assert.equal(runs(), 0, "before this fix the command ran anyway");
    const [res] = resultsFor(cmd.cmd_id);
    assert.equal(res.status, "refused");
    assert.match(res.reason!, /Check the runner's data folder/);
    // Accurate about the one way it could still run: a restart before a save works, while it still verifies.
    assert.ok(res.reason!.includes(`Send it again after ${new Date(t0 + SPAN()).toISOString()}, when this one can no longer run`), res.reason);
    assert.match(res.reason!, /a restart of the runner could still run it, and then both would run/);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "the temp file is removed");
    assert.deepEqual([ledger.has(cmd.cmd_id), ledger.wasRefused(cmd.cmd_id)], [true, true], "kept as refused (before: forgotten, so a copy ran)");
    assert.match(ledger.lastWriteError, /^E[A-Z]+$/);
    // A copy in this process is refused as a replay of a refused id.
    assert.equal(await processNote({ store, secret: SECRET, allow, ledger, now: () => t0 + 2000 }, post(JSON.stringify(cmd))), "rejected: replay");
    assert.ok(resultsFor(cmd.cmd_id).some((r) => r.status === "rejected" && /was refused before, so it does not run: its first result says why/.test(r.reason!)));
    assert.equal(runs(), 0);
    assert.equal(ledger.add("x"), false, "add() reports the failure");
    // The folder can be written again: a new command runs, and the refused ids are written down with it.
    rmSync(p, { recursive: true });
    const next = signedAt(t0 + 3000);
    assert.equal(await processNote({ store, secret: SECRET, allow, ledger, now: () => t0 + 4000 }, post(JSON.stringify(next))), "ok");
    assert.equal(runs(), 1);
    assert.equal(ledger.lastWriteError, "");
    const file = JSON.parse(readFileSync(p, "utf8"));
    assert.deepEqual(file.cmds, [cmd.cmd_id, "x", next.cmd_id]);
    assert.deepEqual(file.refused, [cmd.cmd_id, "x"]);
    // After a restart, the original note (posted again) still does not run.
    const restarted = new Ledger(p, undefined, undefined, t0 + 5000);
    assert.equal(await processNote({ store, secret: SECRET, allow, ledger: restarted, now: () => t0 + 6000 }, post(JSON.stringify(cmd))), "rejected: replay");
    assert.equal(runs(), 1);
  });

  test("a command task whose record cannot be saved is refused too, and does not run", async () => {
    const p = join(dir, "seen.json");
    const ledger = goodLedger(p);
    rmSync(p);
    mkdirSync(p);
    const NS = "tasks";
    const t = putTask(store, { title: "tick", namespace: NS, command: { action: "tick", params: {} }, target: "pc-1" }).task;
    approveTask(store, { id: t.id, if_rev: store.read(t.id)!.rev });
    await pollTasks({ store, secret: SECRET, allow, ledger, runnerId: "pc-1", taskNamespace: NS });
    assert.equal(runs(), 0, "before this fix the task ran (RUNNER.md said it would not)");
    const after = getTask(store, t.id);
    assert.equal(after.status, "failed");
    assert.equal(after.result!.status, "refused");
    assert.match(String(after.result!.reason), /could not save its record of the commands it has run \(E[A-Z]+\), so it did not run the task/);
    assert.equal(after.approval, "none", "the approval was used: it cannot run later");
  });

  test("a rename the file system refuses as busy (a virus scanner holding the file) is tried again for about a second", async () => {
    const p = join(dir, "seen.json");
    const ledger = goodLedger(p);
    const busy = (code: string): Error => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
    let calls = 0;
    try {
      setLedgerRename((from, to) => {
        if (++calls <= 2) throw busy("EPERM");
        renameSync(from, to);
      });
      const cmd = buildCommand(SECRET, "tick", {});
      assert.equal(await processNote({ store, secret: SECRET, allow, ledger }, post(JSON.stringify(cmd))), "ok", "held twice, then saved: it runs");
      assert.equal(calls, 3);
      assert.equal(runs(), 1);
      // Held the whole time: the save fails after about a second, and the command is refused.
      calls = 0;
      setLedgerRename(() => {
        calls++;
        throw busy("EBUSY");
      });
      const started = Date.now();
      assert.equal(ledger.add("held-file"), false);
      assert.ok(Date.now() - started >= 900, `waited ${Date.now() - started} ms`);
      assert.equal(calls, 6, "the first try and five more");
      assert.equal(ledger.lastWriteError, "EBUSY");
      // Any other error is not tried again.
      calls = 0;
      setLedgerRename(() => {
        calls++;
        throw busy("ENOSPC");
      });
      assert.equal(ledger.add("full-disk"), false);
      assert.deepEqual([calls, ledger.lastWriteError], [1, "ENOSPC"]);
    } finally {
      setLedgerRename(undefined);
    }
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "no temp file is left");
  });

  // The waits between rename tries are counted, not timed. A save also writes and syncs a file, and a loaded Windows
  // runner once took 1,001 ms over a save that tried once and did not wait, so a clock cannot tell a retry round from slow
  // disk work.
  test("within one poll, after a save failed for about a second, the next saves fail at once; a new poll tries again", async () => {
    const p = join(dir, "seen.json");
    const ledger = goodLedger(p);
    const busy = (): Error => Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
    const oneRound = [50, 100, 150, 250, 450]; // the waits of one retry round: about a second in all
    let calls = 0;
    let waits: number[] = [];
    try {
      setLedgerRename(() => {
        calls++;
        throw busy();
      });
      setLedgerWait((ms) => {
        waits.push(ms);
      });
      assert.equal(ledger.add("a"), false);
      assert.equal(calls, 6, "the first save in a poll tries for about a second");
      assert.deepEqual(waits, oneRound);
      waits = [];
      assert.equal(ledger.add("b"), false, "still fail closed");
      assert.equal(calls, 7, "the next one tries once");
      assert.deepEqual(waits, [], "no wait");
      ledger.startPoll();
      assert.equal(ledger.add("c"), false);
      assert.equal(calls, 13, "a new poll tries for about a second again");
      assert.deepEqual(waits, oneRound);
      // Through a poll: two commands cost about one second of waiting, not two (before: two retry rounds, more with the
      // end-of-poll save), and neither runs.
      calls = 0;
      waits = [];
      post(JSON.stringify(buildCommand(SECRET, "tick", {})));
      post(JSON.stringify(buildCommand(SECRET, "tick", {})));
      await pollOnce({ store, secret: SECRET, allow, ledger });
      assert.equal(runs(), 0);
      assert.ok(calls >= 7 && calls <= 8, `one retry round, then single tries (${calls})`);
      assert.deepEqual(waits, oneRound, "about one second of waiting in all");
    } finally {
      setLedgerRename(undefined);
      setLedgerWait(undefined);
    }
    // A save that works clears it: the next failure gets its full second again.
    assert.equal(ledger.add("d"), true);
  });

  test("the record is replaced in one step: a temp file next to it, then a rename", () => {
    const p = join(dir, "seen.json");
    const l = goodLedger(p);
    for (let i = 0; i < 50; i++) assert.equal(l.add(`id-${i}`), true);
    assert.deepEqual(readdirSync(dir).sort(), ["seen.json"], "no temp file is left after good saves");
    assert.equal(JSON.parse(readFileSync(p, "utf8")).cmds.length, 50);
  });
});

describe("C5 npm run runner -- init: an empty record that carries the lost-record rule from that moment, safe at any time", () => {
  test("after init the rule runs from init time: a command sent at once is refused, one sent a minute later runs", async () => {
    const t0 = Date.now();
    assert.equal(writeFirstRecord(dir, t0), "created");
    const p = join(dir, "runner-seen.json");
    const first = new Ledger(p, undefined, undefined, t0 + 2000);
    assert.deepEqual(first.guard(t0 + 2000), { from: t0, until: t0 + SPAN() }, "from init, not from the start");
    assert.match(await processNote({ store, secret: SECRET, allow, ledger: first, now: () => t0 + 3000 }, post(JSON.stringify(signedAt(t0 + 1000)))), /^refused: /);
    assert.equal(await processNote({ store, secret: SECRET, allow, ledger: first, now: () => t0 + FUTURE_SKEW_MS + 2000 }, post(JSON.stringify(signedAt(t0 + FUTURE_SKEW_MS + 1000)))), "ok");
    assert.equal(runs(), 1);
    // Started after the rule's end (init a few minutes before the first start): nothing is refused.
    rmSync(p);
    writeFirstRecord(dir, t0 - SPAN() - 1000);
    assert.equal(new Ledger(p, undefined, undefined, t0).guard(t0), null);
    const saved = readFileSync(p, "utf8");
    assert.equal(writeFirstRecord(dir), "exists", "never overwritten");
    assert.equal(readFileSync(p, "utf8"), saved);
  });

  test("init after a lost record: the same command does not run twice (before: init turned the rule off)", async () => {
    const p = join(dir, "runner-seen.json");
    const t0 = Date.now();
    const cmd = signedAt(t0);
    post(JSON.stringify(cmd));
    await pollOnce({ store, secret: SECRET, allow, ledger: goodLedger(p), now: () => t0 + 1000 });
    assert.equal(runs(), 1);
    unlinkSync(p); // the record is lost while the runner is stopped
    assert.equal(writeFirstRecord(dir, t0 + 5000), "created"); // and someone runs init (a pseudo-terminal passes the typed yes)
    const restarted = new Ledger(p, undefined, undefined, t0 + 6000);
    await pollOnce({ store, secret: SECRET, allow, ledger: restarted, now: () => t0 + 7000 });
    assert.equal(runs(), 1, "the note in the store is seen again, and refused");
    assert.ok(resultsFor(cmd.cmd_id).some((r) => r.status === "refused"), "and told so in writing");
  });

  test("the command: asks first, writes once, and refuses while a runner holds the lock", async () => {
    const said: string[] = [];
    const io = { dataDir: dir, out: (t: string) => said.push(t), err: (t: string) => said.push(t) };
    let asked = 0;
    const gate = async (what: string): Promise<void> => void (asked++, assert.equal(what, "Writing an empty data/runner-seen.json"));
    acquireLock(join(dir, "runner.lock")); // this process holds it, like a running runner
    assert.equal(await runnerInit({ ...io, gate }), 1);
    assert.match(said.join("\n"), /A runner is running on this PC \(data\/runner\.lock\): stop it first\. Nothing was changed\./);
    assert.equal(existsSync(join(dir, "runner-seen.json")), false);
    releaseLock(join(dir, "runner.lock"));
    said.length = 0;
    assert.equal(await runnerInit({ ...io, gate }), 0);
    assert.equal(asked, 2);
    assert.match(said.join("\n"), /It is safe to run at any time\./);
    assert.match(said.join("\n"), /Created data\/runner-seen\.json\. Until \S+ the runner refuses commands sent before \S+\./);
    said.length = 0;
    assert.equal(await runnerInit({ ...io, gate }), 0);
    assert.equal(asked, 2, "a record is there: nothing is asked");
    assert.match(said.join("\n"), /is there already, so nothing was changed/);
  });

  test("from a script it is refused, and a typed no changes nothing; an unknown argument is not echoed", () => {
    const record = join(PROJECT_ROOT, "data", "runner-seen.json");
    const had = existsSync(record);
    const start = join(PROJECT_ROOT, "dist", "src", "runner-start.js");
    const env = { ...process.env, MONOMEM_DB_PATH: join(dir, "never.db") };
    if (!had) {
      const script = spawnSync(process.execPath, [start, "init"], { encoding: "utf8", timeout: 20_000, env, input: "yes\n" });
      assert.equal(script.status, 1, script.stderr);
      assert.match(script.stderr, /Refused: Writing an empty data\/runner-seen\.json is a setup step for a person, so a person must run it in a terminal/);
      const tty = "data:text/javascript,Object.assign(process.stdin,{isTTY:true});Object.assign(process.stdout,{isTTY:true})";
      const no = spawnSync(process.execPath, ["--import", tty, start, "init"], { encoding: "utf8", timeout: 20_000, env, input: "no\n" });
      assert.equal(no.status, 1, no.stderr);
      assert.match(no.stdout + no.stderr, /Type "yes" to continue/);
      assert.match(no.stderr, /Not confirmed; nothing changed\./);
      assert.equal(existsSync(record), false, "nothing was written");
    }
    const odd = spawnSync(process.execPath, [start, "--secret-value-typo"], { encoding: "utf8", timeout: 20_000, env });
    assert.equal(odd.status, 1);
    assert.match(odd.stderr, /unknown argument/);
    assert.equal(odd.stderr.includes("secret-value-typo"), false);
    assert.equal(existsSync(join(dir, "never.db")), false, "nothing was started");
  });
});

describe("C4 the runner's number settings are checked at start", () => {
  test("a value that is not a whole number in range is refused by name, never echoed; the default is used meanwhile", () => {
    const r = runnerNumbers({ MONOMEM_RUNNER_FRESHNESS_MS: "5min", MONOMEM_RUNNER_MAX_PER_POLL: "0", MONOMEM_RUNNER_POLL_MS: " 15000 ", MONOMEM_RUNNER_WINDOW_MS: "1e3" });
    assert.equal(r.errors.length, 2, r.errors.join("\n"));
    assert.match(r.errors[0], /^MONOMEM_RUNNER_FRESHNESS_MS must be a whole number from 5000 to 3600000 \(milliseconds\)/);
    assert.match(r.errors[1], /^MONOMEM_RUNNER_MAX_PER_POLL must be a whole number from 1 to 10000/);
    assert.equal(r.errors.some((e) => e.includes("5min")), false, "the value is not printed");
    assert.equal(r.values.freshnessMs, 300_000, "not NaN");
    assert.equal(r.values.maxPerPoll, 10);
    assert.equal(r.values.pollMs, 15_000, "spaces around a number are fine");
    assert.equal(r.values.windowMs, 1000, "a whole number written another way is fine");
    for (const bad of ["NaN", "Infinity", "-1", "2.5", "300000ms", "1e400", "0x10"]) {
      assert.equal(runnerNumbers({ MONOMEM_RUNNER_TIMEOUT_MS: bad }).errors.length, 1, bad);
    }
    assert.deepEqual(runnerNumbers({}).errors, []);
    assert.equal(runnerNumbers({ MONOMEM_RUNNER_RETENTION_DAYS: "0" }).values.retentionDays, 0, "0 still turns pruning off");
  });

  test("a freshness window that is not a positive number verifies nothing (before this fix NaN let a 30-day-old command through)", () => {
    const old = JSON.stringify(signedAt(Date.now() - 30 * 86_400_000));
    for (const f of [NaN, 0, -1, Infinity]) {
      const v = verifyCommand(SECRET, old, Date.now(), f);
      assert.equal(v.ok, false, String(f));
      assert.equal(v.ok ? "" : v.reason, "the runner's freshness setting is not a valid number");
    }
  });

  test("the runner refuses to start on a bad setting, before it takes the lock or opens the store", () => {
    const lock = join(PROJECT_ROOT, "data", "runner.lock");
    const hadLock = existsSync(lock);
    const db = join(dir, "never.db");
    const r = spawnSync(process.execPath, [join(PROJECT_ROOT, "dist", "src", "runner-start.js")], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, MONOMEM_RUNNER_SECRET: "fake-test-secret", MONOMEM_RUNNER_FRESHNESS_MS: "5min", MONOMEM_DB_PATH: db },
    });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /\[monomem:runner\] refusing to start: MONOMEM_RUNNER_FRESHNESS_MS must be a whole number from 5000 to 3600000/);
    assert.equal(r.stderr.includes("5min"), false);
    assert.equal(r.stderr.includes("fake-test-secret"), false);
    assert.equal(existsSync(lock), hadLock, "the lock was not taken");
    assert.equal(existsSync(db), false, "the store was not opened");
  });
});
