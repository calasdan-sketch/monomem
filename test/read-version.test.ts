// The version (rev) each recorded read handed out: stored with the read, shown as "read v3, now v5", never guessed.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../src/store.js";
import { actorStore } from "../src/actor.js";
import { noteTouched, touchedText, type Touched } from "../src/blast-radius.js";
import { readersOf } from "../src/store/readers.js";
import { readVersions, readsOf, recordNoteReads } from "../src/store/note-reads.js";
import { receiptAdd } from "../src/receipts.js";
import { readersCmd } from "../src/cli/handoff-digest.js";
import { putTask, claimTask, writeHandoff, listHandoffs } from "../src/tasks.js";
import { injectContext } from "../src/context-inject.js";
import { promptStep } from "../src/prompt/step.js";
import { noteWhy } from "../src/why.js";
import { askTimeline, blame } from "../src/blame.js";
import { buildHandoffDigest } from "../src/handoff-digest.js";
import { memoryIndex } from "../src/progressive.js";
import { DASHBOARD_JS } from "../src/dashboard.js";

const as = <T>(label: string, fn: () => T): T => actorStore.run({ label, authed: true }, fn);
const ALL = { includeSuperseded: false, includeDistrusted: false, showHeld: false };
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
const edit = (s: Store, id: number, body: string): void => void as("alice", () => s.update(id, { body }));
// A read as the tools log it: the reply's own payload.
const read = (s: Store, who: string, id: number): void => as(who, () => s.logAccess({ tool: "memory_read", payload: { note: s.read(id) } }));
const touched = (s: Store, id: number): Touched => noteTouched(s, s.read(id)!, { operator: true });
// The first line of a report that names `who`.
const lineOf = (text: string, who: string): string => text.split("\n").find((l) => l.includes(who)) ?? "";
const ends = (text: string, who: string, end: string): void => assert.ok(lineOf(text, who).endsWith(end), `"${lineOf(text, who)}" should end with "${end}"`);
const has = (text: string, part: string): void => assert.ok(text.includes(part), `"${part}" not in: ${text}`);

// note_reads as 1.6 to 1.14 made it, and the statement they write it with.
const OLD_SCHEMA = "CREATE TABLE IF NOT EXISTS note_reads (at TEXT NOT NULL, writer TEXT NOT NULL, tool TEXT NOT NULL, note_id INTEGER NOT NULL)";
const OLD_INSERT = "INSERT INTO note_reads (at, writer, tool, note_id) SELECT ?, ?, ?, value FROM json_each(?)";

// The dashboard's own rendering of the answer (what "What did this touch?" shows).
function dashboardHtml(t: Touched): string {
  const noop = (): void => {};
  const el = (): unknown => ({ value: "", style: {}, addEventListener: noop, setAttribute: noop, getAttribute: () => null, appendChild: noop, focus: noop, classList: { add: noop, remove: noop } });
  const kept = { getItem: () => null, setItem: noop, removeItem: noop };
  const ctx = vm.createContext({ T: JSON.stringify(t), document: { getElementById: el, addEventListener: noop, querySelector: el, querySelectorAll: () => [], createElement: el, body: el(), documentElement: el() }, window: { addEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop }) }, navigator: {}, location: { hash: "" }, history: {}, sessionStorage: kept, localStorage: kept, fetch: () => new Promise(() => {}), setTimeout: () => 0, clearTimeout: noop, setInterval: () => 0 });
  try {
    vm.runInContext(DASHBOARD_JS, ctx);
  } catch {
    // boot needs a fuller page; the functions are defined before it runs
  }
  return vm.runInContext("touchedHtml(JSON.parse(T))", ctx) as string;
}

test("an edit between two reads: each read keeps the version it was handed", async () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "db choice", body: "one" }));
    read(s, "agent-a", n.id);
    await tick();
    edit(s, n.id, "two");
    read(s, "agent-a", n.id);
    read(s, "agent-b", n.id);
    assert.deepEqual(readsOf(s.db, n.id).map((r) => [r.writer, r.rev]), [["agent-a", 1], ["agent-a", 2], ["agent-b", 2]]);
    let t = touched(s, n.id);
    assert.equal(t.rev, 2);
    ends(touchedText(t), "agent-a", "; read v1, v2 (the current version)");
    edit(s, n.id, "three");
    t = touched(s, n.id);
    assert.deepEqual(t.reads.map((r) => r.rev), [1, 2, 2], "a later edit does not move what was read");
    ends(touchedText(t), "agent-a", "; read v1, v2, now v3");
    ends(touchedText(t), "agent-b", "; read v2, now v3");
    const r = readersOf(s.db, n.id, 3);
    assert.deepEqual(r.readers.map((x) => [x.writer, x.last_rev, x.version]).sort(), [["agent-a", 2, "read v1, v2, now v3"], ["agent-b", 2, "read v2, now v3"]]);
    assert.deepEqual(r.recent.map((x) => x.rev), [2, 2, 1]);
  } finally {
    s.close();
  }
});

test("the version is the one in the reply, not the note's version when the row is written", () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "n", body: "one" }));
    const reply = { note: s.read(n.id) }; // the reply is built ...
    edit(s, n.id, "two"); // ... another app edits the note ...
    as("agent-a", () => s.logAccess({ tool: "memory_read", payload: reply })); // ... and only then is the read logged
    assert.equal(readsOf(s.db, n.id)[0].rev, 1);
    // A reply with no version in it records none; a note shown twice counts as the newest version shown.
    as("agent-b", () => s.logAccess({ tool: "memory_stats", payload: { mostAccessed: [{ id: n.id, title: "n" }] } }));
    as("agent-c", () => s.logAccess({ tool: "memory_since", payload: { changes: [{ id: n.id, rev: 2 }, { id: n.id, rev: 1 }, { id: n.id }] } }));
    assert.deepEqual(readsOf(s.db, n.id).slice(1).map((r) => [r.writer, r.rev]), [["agent-b", null], ["agent-c", 2]]);
    ends(touchedText(touched(s, n.id)), "agent-b", "; version not recorded");
  } finally {
    s.close();
  }
});

test("an edit between a read and a claim: the task says which version its claimer last read, still only likely", async () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "plan", body: "one" }));
    const job = as("alice", () => putTask(s, { title: "do it", status: "planned" }).task);
    read(s, "agent-a", n.id);
    await tick();
    edit(s, n.id, "two");
    await tick();
    as("agent-a", () => claimTask(s, { id: job.id, owner: "agent-a" }));
    await tick();
    read(s, "agent-a", n.id); // read again after the claim: it does not change what the claim was based on
    const t = touched(s, n.id);
    assert.equal(t.claimed_tasks.length, 1);
    assert.deepEqual([t.claimed_tasks[0].read_rev, t.claimed_tasks[0].version, t.claimed_tasks[0].basis], [1, "last read v1, now v2", "likely"]);
    has(touchedText(t), "Tasks claimed after reading it (likely):");
    ends(touchedText(t), "do it", " (last read v1, now v2)");
    const html = dashboardHtml(t);
    has(html, ": read v1, v2 (the current version)");
    has(html, ": last read v1, now v2");
  } finally {
    s.close();
  }
});

test("an old database keeps its rows, says 'version not recorded', and an older version can still write to it", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-readrev-"));
  const path = join(dir, "state.db");
  try {
    let s = new Store(path);
    const n = as("alice", () => s.create({ title: "n", body: "one" }));
    s.db.exec("DROP TABLE IF EXISTS note_reads");
    s.db.exec(OLD_SCHEMA);
    s.db.prepare(OLD_INSERT).run(new Date(Date.now() - 1000).toISOString(), "agent-old", "memory_read", JSON.stringify([n.id]));
    s.close();

    s = new Store(path);
    // Looking does not change the table, and does not guess even though the note was only ever at v1.
    assert.deepEqual(readsOf(s.db, n.id).map((r) => r.rev), [null]);
    assert.equal(readersOf(s.db, n.id, 1).readers[0].version, "version not recorded");
    ends(touchedText(touched(s, n.id)), "agent-old", "; version not recorded");
    has(dashboardHtml(touched(s, n.id)), ": version not recorded");
    const cols = (): string[] => (s.db.prepare("SELECT name FROM pragma_table_info('note_reads')").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(!cols().includes("rev"));
    // The first new read adds the column; the old row stays as it was.
    read(s, "agent-old", n.id);
    assert.ok(cols().includes("rev"));
    assert.deepEqual(readsOf(s.db, n.id).map((r) => r.rev), [null, 1]);
    ends(touchedText(touched(s, n.id)), "agent-old", "; read v1 (the current version); version not recorded for 1 other read");
    s.close();

    // An older version: it runs its own CREATE (nothing happens) and its own four-column INSERT.
    const old = new DatabaseSync(path);
    old.exec(OLD_SCHEMA);
    old.prepare(OLD_INSERT).run(new Date().toISOString(), "agent-old", "memory_read", JSON.stringify([n.id]));
    old.close();
    s = new Store(path);
    assert.deepEqual(readsOf(s.db, n.id).map((r) => r.rev), [null, 1, null]);
    s.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a session start keeps the version it showed; an older receipt table gets the column and keeps its rows", () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "n", body: "one" }));
    s.db.exec("CREATE TABLE memory_receipts (session_id TEXT NOT NULL, note_id INTEGER NOT NULL, namespace TEXT NOT NULL DEFAULT '', client TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, rank INTEGER NOT NULL, why TEXT NOT NULL DEFAULT '', tokens INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (session_id, note_id))");
    s.db.prepare("INSERT INTO memory_receipts (session_id, note_id, client, at, rank) VALUES ('old', ?, 'claude', ?, 1)").run(n.id, new Date(Date.now() - 1000).toISOString());
    assert.deepEqual(touched(s, n.id).reads.map((r) => r.rev), [null]);
    receiptAdd(s, { sessionId: "new", namespace: "", client: "codex", shown: [{ id: n.id, why: "", tokens: 1, rev: 1 }] });
    edit(s, n.id, "two");
    const t = touched(s, n.id);
    assert.deepEqual(t.reads.map((r) => [r.session_id, r.rev]), [["old", null], ["new", 1]]);
    ends(touchedText(t), "codex", "; read v1, now v2");
  } finally {
    s.close();
  }
});

test("index rows carry the version they show, so an index read is recorded with it", () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "n", body: "one" }));
    edit(s, n.id, "two");
    const payload = memoryIndex(s, {}, {});
    as("agent-a", () => s.logAccess({ tool: "memory_index", payload }));
    assert.deepEqual(readsOf(s.db, n.id).map((r) => r.rev), [2]);
  } finally {
    s.close();
  }
});

test("monomem why <id> --readers prints the version next to each reader", () => {
  const s = new Store(":memory:");
  const lines: string[] = [];
  const log = console.log;
  try {
    const n = as("alice", () => s.create({ title: "n", body: "one" }));
    read(s, "agent-a", n.id);
    edit(s, n.id, "two");
    console.log = (l: unknown) => void lines.push(String(l));
    readersCmd(s, s.read(n.id)!, false);
  } finally {
    console.log = log;
    s.close();
  }
  has(lines.join("\n"), "is at v2, last changed");
  ends(lines.join("\n"), "agent-a", "; read v1, now v2; via memory_read");
});

test("readVersions words: many versions are counted, order is by last read, the list is bounded", () => {
  const r = (...v: Array<number | null>): Array<{ rev: number | null }> => v.map((rev) => ({ rev }));
  assert.equal(readVersions(r(3), 5).version, "read v3, now v5");
  assert.equal(readVersions(r(null), 5).version, "version not recorded");
  assert.equal(readVersions(r(3, 5, 3), 5).version, "read v5, v3, now v5");
  assert.equal(readVersions(r(1, 2, 3, 4), 9).version, "read 4 versions, the latest v4, now v9");
  const last = readVersions(r(3, null), 5);
  assert.deepEqual([last.last_rev, last.reads_without_version, last.version], [null, 1, "read v3, now v5; version not recorded for 1 other read"]);
  assert.equal(readVersions(r(...Array.from({ length: 100 }, (_, i) => i + 1)), 100).revs.length, 20);
});

test("a session start before the claim counts as the version last handed out", async () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "plan", body: "one" }));
    const job = as("alice", () => putTask(s, { title: "do it", status: "planned" }).task);
    read(s, "agent-a", n.id);
    await tick();
    edit(s, n.id, "two");
    await tick();
    receiptAdd(s, { sessionId: "s1", namespace: "", client: "agent-a", shown: [{ id: n.id, why: "", tokens: 1, rev: 2 }] });
    await tick();
    as("agent-a", () => claimTask(s, { id: job.id, owner: "agent-a" }));
    edit(s, n.id, "three");
    assert.deepEqual(touched(s, n.id).claimed_tasks.map((c) => [c.read_rev, c.version, c.basis]), [[2, "last read v2, now v3", "likely"]]);
  } finally {
    s.close();
  }
});

test("with more than 200 readers, an early reader that came back still has its versions", () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "n", body: "one" }));
    const at = (i: number): string => new Date(Date.now() - 60_000 + i).toISOString();
    recordNoteReads(s.db, at(0), "early", "memory_read", [[n.id, 1]]);
    for (let i = 1; i <= 200; i++) recordNoteReads(s.db, at(i), `r${i}`, "memory_read", [[n.id, 1]]);
    recordNoteReads(s.db, at(201), "early", "memory_read", [[n.id, 1]]);
    const text = touchedText(touched(s, n.id));
    ends(text, "early", "; read v1 (the current version)");
    assert.ok(!text.includes("undefined"));
  } finally {
    s.close();
  }
});

test("the real session start and prompt recall keep the version they showed", async () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "zorblax deploy", body: "the zorblax layer shards by tenant" }));
    edit(s, n.id, "the zorblax layer shards by region");
    for (let i = 0; i < 30; i++) as("alice", () => s.create({ title: `filler ${i}`, body: `nothing here ${i}` }));
    await as("agent-a", () => injectContext(s, { sessionId: "s-start", signals: { branch: "", diffFiles: [] }, tokens: 5000 }));
    assert.ok(promptStep(s, "s-prompt", "how does the zorblax layer deploy?", { recall: true, client: "agent-b" }).recalled.includes(n.id));
    assert.deepEqual(touched(s, n.id).reads.map((r) => [r.session_id, r.rev]).sort(), [["s-prompt", 2], ["s-start", 2]]);
  } finally {
    s.close();
  }
});

test("answers made of rows are recorded with the version each row shows", async () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "zorblax deploy", body: "one" }));
    edit(s, n.id, "two");
    const h = as("alice", () => writeHandoff(s, { surface: "cli", summary: "done", next_step: "next" }).handoff);
    const payloads: Array<[string, number, unknown]> = [
      ["why", n.id, noteWhy(s, s.read(n.id)!)],
      ["blame", n.id, await blame(s, "zorblax", ALL)],
      ["ask", n.id, await askTimeline(s, "zorblax", ALL)],
      ["digest", n.id, buildHandoffDigest(s, { since: "2000-01-01T00:00:00Z" })],
      ["handoffs", h.id, { handoffs: listHandoffs(s, {}) }],
    ];
    for (const [tool, id, payload] of payloads) {
      as(`by-${tool}`, () => s.logAccess({ tool, payload }));
      assert.deepEqual(readsOf(s.db, id).filter((r) => r.writer === `by-${tool}`).map((r) => r.rev), [s.read(id)!.rev], tool);
    }
  } finally {
    s.close();
  }
});

test("the ids of held writes in a digest are not reads of the notes with those numbers", () => {
  const s = new Store(":memory:");
  try {
    const n = as("alice", () => s.create({ title: "n", body: "one" }));
    as("agent-a", () => s.logAccess({ tool: "GET /digest", payload: { by_writer: [], held: [{ id: n.id, writer: "x", namespace: "default", op: "create" }] } }));
    assert.deepEqual(readsOf(s.db, n.id), []);
  } finally {
    s.close();
  }
});
