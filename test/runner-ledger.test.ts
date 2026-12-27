// Unreleased (C): the runner's replay ledger. An executed command id is kept at least until the command can no longer verify
// (its issued time + the freshness window + the 60 s future allowance), whatever the count; when the cap would have to drop
// one that can still verify, new commands are refused in writing instead. And the store's result notes do NOT stop a re-run
// once the ledger is lost (the runner never reads them back; a token holder can delete them), so a runner that starts with
// its ledger missing or unreadable runs only commands issued after it started, for one validity span.
import "./setup-env.js";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, type NoteRecord } from "../src/store.js";
import {
  FUTURE_SKEW_MS,
  Ledger,
  RUNNER,
  buildCommand,
  pollOnce,
  processNote,
  signCommand,
  validitySpanMs,
  type Allowlist,
  type CommandEnvelope,
} from "../src/runner.js";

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

  test("the time each id may go survives a restart; an older file without it keeps each id one full span", () => {
    const p = join(dir, "seen.json");
    const t0 = Date.now();
    goodLedger(p).add("kept", t0, t0);
    const file = JSON.parse(readFileSync(p, "utf8"));
    assert.deepEqual(file.cmds, ["kept"]);
    assert.deepEqual(file.keep, [t0 + SPAN()]);
    assert.equal(new Ledger(p).has("kept"), true);
    writeFileSync(p, JSON.stringify({ cmds: ["old"], notes: [3] }));
    const loadedAt = Date.now();
    const l = new Ledger(p, 1);
    assert.equal(l.guard(), null, "an older file reads fine: no start-up guard");
    assert.equal(l.refusal(loadedAt + SPAN() - 1000, loadedAt + SPAN() - 1000)?.code, "ledger-full", "kept a full span after loading");
    assert.equal(l.refusal(loadedAt + SPAN() + 1000, loadedAt + SPAN() + 1000), null);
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
    test(`ledger ${how} at restart: the same command does not run again; a new one does`, async () => {
      const p = join(dir, "seen.json");
      const cmd = buildCommand(SECRET, "tick", {});
      post(JSON.stringify(cmd));
      await pollOnce({ store, secret: SECRET, allow, ledger: goodLedger(p) });
      assert.equal(runs(), 1);
      await new Promise((r) => setTimeout(r, 5)); // the restart happens after the command was sent
      if (how === "damaged") writeFileSync(p, "{{{not json");
      else unlinkSync(p);
      const restarted = new Ledger(p);
      const g = restarted.guard();
      assert.ok(g && g.until - g.from === SPAN(), "the guard lasts one validity span");
      await pollOnce({ store, secret: SECRET, allow, ledger: restarted });
      assert.equal(runs(), 1, "not run a second time");
      const second = resultsFor(cmd.cmd_id).find((r) => r.status !== "ok")!;
      assert.equal(second.status, "refused");
      assert.match(second.reason!, /record of the commands it has run was missing or unreadable when the runner started/);
      assert.match(second.reason!, /look for an earlier result for this command; otherwise send it again/);
      const fresh = buildCommand(SECRET, "tick", {});
      post(JSON.stringify(fresh));
      await pollOnce({ store, secret: SECRET, allow, ledger: restarted });
      assert.equal(runs(), 2, "a command sent after the restart runs");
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
    assert.equal(second.refusal(t0 + 10_000, t0 + 30_000), null, "sent after it");
    assert.equal(second.guard(t0 + SPAN()), null);
    const third = new Ledger(p, undefined, undefined, t0 + SPAN() + 1);
    assert.equal(third.guard(t0 + SPAN() + 1), null);
    assert.equal(third.refusal(t0 - 1, t0 + SPAN() + 1), null, "the rule has ended (such a command is stale anyway)");
  });

  test("in the first minute after a lost ledger, a command dated ahead of this PC's clock is refused; with a good ledger it runs", async () => {
    const t0 = Date.now();
    const ahead = signedAt(t0 + 20_000);
    const lost = new Ledger(join(dir, "lost.json"), undefined, undefined, t0);
    const v = await processNote({ store, secret: SECRET, allow, ledger: lost, now: () => t0 + 1000 }, post(JSON.stringify(ahead)));
    assert.match(v, /^refused: this command is dated ahead of this PC's clock, in the first minute after the runner started without its record/);
    assert.equal(runs(), 0);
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
});
