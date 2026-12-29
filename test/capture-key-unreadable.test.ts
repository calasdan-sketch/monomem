// 1.14.0 review: capture while the key file cannot be read. The hook said it was "keeping the event for later" and then
// dropped it; a failure after the event was stored kept the event a second time; and the distiller swallowed a failed note
// write and marked its events done, so those notes were lost without a word.
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureKey, keyPath, KeyFileUnreadableError } from "../src/crypto.js";
import { Store } from "../src/store.js";
import { captureHook } from "../src/hook.js";
import { normalizeHookInput, recordEvent } from "../src/capture.js";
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
