// 1.14.0 review: capture while the key file cannot be read. The hook said it was "keeping the event for later" and then
// dropped it; a failure after the event was stored kept the event a second time; and the distiller swallowed a failed note
// write and marked its events done, so those notes were lost without a word.
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureKey, keyPath, KeyFileUnreadableError, loadKey } from "../src/crypto.js";
import { Store } from "../src/store.js";
import { captureHook } from "../src/hook.js";
import { drainSpool, normalizeHookInput, recordEvent, SPOOL_FILE, spoolEvent } from "../src/capture.js";
import { auditPath } from "../src/security.js";
import { distillSession } from "../src/extract.js";
import { keyBusy } from "./key-busy.js";

const WORD = "quillomarvendite";

/** An encrypted store (a fake, throwaway key) in a new folder with one sealed note; removed after `fn`. */
async function withSealed(fn: (w: { dir: string; db: string; kp: string; store: Store; id: number }) => unknown): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "om-key-callers-"));
  const db = join(dir, "state.db");
  ensureKey(dir);
  const store = new Store(db);
  try {
    const id = store.create({ namespace: "work", title: "port note", body: `staging listens on ${WORD}` }).id;
    await fn({ dir, db, kp: keyPath(dir), store, id });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const denied = () => "EACCES"; // a lasting failure: fails at once, no waiting

// ---- capture ---------------------------------------------------------------------------------------------------------

test("hook: an event that cannot be kept sealed is said to be dropped, never \"keeping the event for later\"", () =>
  withSealed(async ({ dir, db, kp }) => {
    const said: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((s: string) => (said.push(String(s)), true)) as typeof process.stderr.write;
    let r: string;
    try {
      r = await keyBusy(kp, denied, () => captureHook("user-prompt", { session_id: "s1", cwd: dir, prompt: "hello" }, { dataDir: dir, dbPath: db, env: { MONOMEM_CAPTURE: "on" } }));
    } finally {
      process.stderr.write = realWrite;
    }
    assert.equal(r, "dropped", said.join(""));
    assert.doesNotMatch(said.join(""), /keeping the event for later/);
    assert.match(said.join(""), /the event was dropped: the key file cannot be read, and an event is never kept unsealed/);
  }));

test("hook: a step after the event was stored fails: the event is not kept a second time", () =>
  withSealed(async ({ dir, db, kp, store }) => {
    playSession(store, "s2"); // events to distill at the stop, so the distill step looks at the key file
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    let r: string;
    try {
      // The key can be read while the event is stored; looks made from the distill step fail.
      r = await keyBusy(kp, () => (/distillSession/.test(stack()) ? "EACCES" : false), () => captureHook("stop", { session_id: "s2", cwd: dir }, { dataDir: dir, dbPath: db, env: { MONOMEM_CAPTURE: "on" } }));
    } finally {
      process.stderr.write = realWrite;
    }
    assert.equal(r, "stored");
    assert.ok(!existsSync(join(dir, "capture-spool.jsonl")) || readFileSync(join(dir, "capture-spool.jsonl"), "utf8").trim() === "", "the stored event was spooled again");
  }));

const stack = (): string => {
  const l = Error.stackTraceLimit;
  Error.stackTraceLimit = 50;
  try {
    return new Error().stack ?? "";
  } finally {
    Error.stackTraceLimit = l;
  }
};

/** A session whose events make three observations (the fixture of test/extract.test.ts). */
function playSession(store: Store, sid: string): void {
  const CWD = "C:/work/app";
  const steps: Array<[string, Record<string, unknown>]> = [
    ["user-prompt", { prompt: "the parser crashes on empty input, please fix" }],
    ["post-tool", { tool_name: "Read", tool_input: { file_path: `${CWD}/src/parser.ts` }, tool_response: "text" }],
    ["post-tool", { tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout: "ℹ tests 10\nℹ fail 1" } }],
    ["post-tool", { tool_name: "Edit", tool_input: { file_path: `${CWD}/src/parser.ts`, old_string: "a", new_string: "b" }, tool_response: {} }],
    ["post-tool", { tool_name: "Bash", tool_input: { command: "npm test" }, tool_response: { stdout: "ℹ tests 10\nℹ fail 0" } }],
    ["post-tool", { tool_name: "Bash", tool_input: { command: 'git commit -m "fix(parser): handle empty input"' }, tool_response: { stdout: "[main abc123] fix(parser): handle empty input" } }],
    ["post-tool", { tool_name: "Edit", tool_input: { file_path: `${CWD}/README.md`, old_string: "a", new_string: "b" }, tool_response: {} }],
  ];
  const at0 = Date.now();
  steps.forEach(([ev, raw], i) => recordEvent(store, normalizeHookInput(ev as never, { session_id: sid, cwd: CWD, ...raw }, new Date(at0 + i * 1000)), "default"));
}
const observations = (s: Store, sid: string): number => s.list({ kinds: ["observation"], sessionId: sid, limit: 100 }).total;
const distilledTo = (s: Store, sid: string): number => Number((s.captureDb().prepare("SELECT distilled_seq AS d FROM sessions WHERE id = ?").get(sid) as { d: number }).d);

test("distill: no observation could be written (the key file cannot be read): the events stay to do, and the next distill writes them once", () =>
  withSealed(({ store }) => {
    playSession(store, "d1");
    const real = store.create.bind(store);
    store.create = (() => {
      throw new KeyFileUnreadableError(join(tmpdir(), "k", ".key"), "EBUSY");
    }) as typeof store.create;
    let r: ReturnType<typeof distillSession>;
    try {
      r = distillSession(store, "d1");
    } finally {
      store.create = real;
    }
    assert.equal(observations(store, "d1"), 0);
    assert.equal(distilledTo(store, "d1"), 0, "the events were marked done although nothing was written");
    assert.match(String(r.problem), /observations not written .*the next distill tries again/);
    assert.equal(distillSession(store, "d1").observations, 3);
    assert.equal(observations(store, "d1"), 3, "an observation was written twice");
  }));

test("distill: a write fails part way: what was written is not written again, and the rest is said to be lost", () =>
  withSealed(({ store }) => {
    playSession(store, "d2");
    const real = store.create.bind(store);
    let calls = 0;
    store.create = ((...a: Parameters<typeof store.create>) => {
      if (++calls === 2) throw new Error("injected: disk full");
      return real(...a);
    }) as typeof store.create;
    let r: ReturnType<typeof distillSession>;
    try {
      r = distillSession(store, "d2");
    } finally {
      store.create = real;
    }
    assert.equal(observations(store, "d2"), 1);
    assert.match(String(r.problem), /2 observations were lost \(injected: disk full\)/);
    distillSession(store, "d2");
    assert.equal(observations(store, "d2"), 1, "an observation was written twice");
  }));

// ---- 1.14.0 review, round 2 ---------------------------------------------------------------------------------------------

const auditText = (): string => (existsSync(auditPath()) ? readFileSync(auditPath(), "utf8") : "");
const spoolLines = (dir: string): string[] => (existsSync(join(dir, SPOOL_FILE)) ? readFileSync(join(dir, SPOOL_FILE), "utf8").split("\n").filter((l) => l.trim()) : []);

// MEDIUM: a line that could not be stored was sealed again to go back to the spool. With the key file unreadable that
// threw too, so the event counted as dropped on its first try, and the audit said "dropped after 5 tries".
test("spooled events drained while the key file cannot be read are kept for the next drain, and the audit says nothing false", () =>
  withSealed(({ dir, kp, store }) => {
    const key = loadKey(dir)!;
    for (let i = 0; i < 3; i++) spoolEvent(dir, { session_id: "sp1", cwd: dir, event: "user-prompt", tool: "", input: `prompt ${i}`, output: "", ok: true, bytes: 8, at: new Date().toISOString(), namespace: "work" } as never, key);
    const before = auditText().length;
    const stored = keyBusy(kp, (_n, look) => (look === "stat" ? "EBUSY" : false), () => drainSpool(store, dir));
    assert.equal(stored, 0);
    const kept = spoolLines(dir);
    assert.equal(kept.length, 3, "spooled events were lost");
    assert.ok(kept.every((l) => typeof JSON.parse(l).sealed === "string" && JSON.parse(l).tries === 1), "a line was not kept sealed, as it was, with one try counted");
    assert.doesNotMatch(auditText().slice(before), /dropped/, "the audit says events were dropped");
    assert.equal(drainSpool(store, dir), 3, "the next drain did not store them");
    assert.deepEqual(spoolLines(dir), []);
    const n = store.captureDb().prepare("SELECT count(*) AS n FROM capture_events WHERE session_id = ?").get("sp1") as { n: number };
    assert.equal(Number(n.n), 3, "an event was stored twice or not at all");
  }));

// LOW: a note stored and then a failure linking its files counted as "not written": the next distill wrote it again, and
// the report called it lost.
test("distill: a note stored whose files could not be linked counts as written, is never written again, and the report says only that", () =>
  withSealed(({ store }) => {
    playSession(store, "d3");
    const real = store.linkNoteFiles.bind(store);
    let calls = 0;
    store.linkNoteFiles = ((...a: Parameters<typeof store.linkNoteFiles>) => {
      if (++calls === 1) throw new Error("injected: link failed");
      return real(...a);
    }) as typeof store.linkNoteFiles;
    let r: ReturnType<typeof distillSession>;
    try {
      r = distillSession(store, "d3");
    } finally {
      store.linkNoteFiles = real;
    }
    assert.equal(r.observations, 3);
    assert.match(String(r.problem), /the files of 1 note were not linked \(injected: link failed\); the notes are stored/);
    assert.doesNotMatch(String(r.problem), /lost|not written/);
    distillSession(store, "d3");
    assert.equal(observations(store, "d3"), 3, "an observation was written twice");
  }));

// ---- 1.14.0 review, round 3 ---------------------------------------------------------------------------------------------

// MEDIUM: the store refused the event (sealed notes, key file missing), loadKey said "no key", and the hook spooled the
// event in plain text (1.5.0 to 1.13.0).
test("hook: a sealed store whose key file is missing: the event is dropped and said so, never spooled in plain text", () =>
  withSealed(async ({ dir, db, kp }) => {
    renameSync(kp, join(dir, "key-moved-elsewhere"));
    const said: string[] = [];
    const realWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((x: string) => (said.push(String(x)), true)) as typeof process.stderr.write;
    let r: string;
    try {
      r = await captureHook("user-prompt", { session_id: "s9", cwd: dir, prompt: "my private plan is zorbquintavelle" }, { dataDir: dir, dbPath: db, env: { MONOMEM_CAPTURE: "on" } });
    } finally {
      process.stderr.write = realWrite;
    }
    assert.equal(r, "dropped", said.join(""));
    const spool = join(dir, SPOOL_FILE);
    assert.ok(!existsSync(spool) || !readFileSync(spool, "utf8").includes("zorbquintavelle"), "the prompt was spooled in plain text");
    assert.match(said.join(""), /the event was dropped: this store holds sealed notes and its key file is missing, and an event is never kept unsealed/);
  }));
