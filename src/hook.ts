// `monomem hook <event>`: the agent's lifecycle hooks (Claude Code: SessionStart, UserPromptSubmit, PostToolUse,
// PostToolUseFailure, Stop, SubagentStop, SessionEnd, PreCompact; Codex, Gemini CLI and Muse are mapped onto the same events in setup.ts hookHosts).
//
// FAIL-OPEN, ALWAYS: whatever happens (garbage on stdin, no database, a database from another version, a locked file, a
// bug) the process exits 0 and prints either nothing or one valid hook JSON object on stdout. Capture is a bonus; it must
// never cost the agent a turn. The database is opened WITHOUT migrating (a one-way upgrade is never the hook's call) and
// with a short lock wait; when it cannot be used, the already-redacted event goes to a JSONL spool in the data directory
// (or, when MONOMEM_HOOK_URL and MONOMEM_HOOK_TOKEN are set, to POST <url>/capture first) and a later hook drains it.
//
// session-start also prints the start-of-session context (recall.ts / context-inject.ts), exactly like `monomem recall`.
// user-prompt prints one title line per note other writers saved since the previous prompt (nothing when there are none).
// file-context (PreToolUse on Read) prints what memory knows about the file about to be read (file-context.ts); advisory only.
// action-guard (PreToolUse, opt-in) asks the person before a listed action once the session read outside content (action-guard.ts).
// session-start also adds one line when AGENTS.md / CLAUDE.md changed since the last session (rules-watch.ts).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { keyPath, loadKey } from "./crypto.js";
import { asideKeyFiles, markSealed, sealedMarkerPath } from "./store/key-marks.js";
import { spawn } from "node:child_process";
import { selfCommand } from "./self.js";
import { parsePayload } from "./hook-stdin.js";
import { HOOK_EVENTS, type HookEvent, captureSettings, normalizeHookInput, shouldCapture, recordEvent, spoolEvent, drainSpool, SPOOL_FILE, type CaptureEvent } from "./capture.js";

export { STDIN_MAX, readStdin, parsePayload } from "./hook-stdin.js";
/** Lock wait for the hook's database open: a busy database means "spool it", never "make the agent wait". */
const HOOK_BUSY_MS = 250;
const REST_TIMEOUT_MS = 2000;

export interface HookOptions {
  dbPath?: string;
  dataDir?: string;
  env?: NodeJS.ProcessEnv;
  /** Run the optional LLM summary in this process (tests) instead of a detached child (the CLI default). */
  llmInline?: boolean;
}

/**
 * Hand the LLM summary to a detached child: a local model can take a minute, and the host waits on session-end.
 * Fails open: if the child cannot start, the automatic summary stays.
 */
function spawnLlmSummary(sessionId: string, dbPath: string, env: NodeJS.ProcessEnv): void {
  try {
    const self = selfCommand(["hook", "llm-summary", "--db", dbPath]);
    const child = spawn(self.command, self.args, { env: { ...process.env, ...env }, detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    child.on("error", () => {});
    child.stdin?.end(JSON.stringify({ session_id: sessionId }));
    child.unref();
  } catch {
    /* fail open */
  }
}

async function postCapture(env: NodeJS.ProcessEnv, ev: CaptureEvent & { namespace: string }): Promise<boolean> {
  const url = (env.MONOMEM_HOOK_URL ?? "").trim().replace(/\/+$/, "");
  const token = (env.MONOMEM_HOOK_TOKEN ?? "").trim();
  if (!url || !token) return false;
  try {
    const r = await fetch(`${url}/capture`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(ev),
      signal: AbortSignal.timeout(REST_TIMEOUT_MS),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/**
 * With no key file: does the store at `dbPath` hold sealed notes? The open store's count, else a short read-only look (it
 * waits a little for a lock). When neither works, a sign read without opening the database says it may (`sign`): the
 * sealed marker, MONOMEM_KEY_FILE, a key `encrypt disable` moved aside, or sealed events already in the spool.
 */
async function sealedState(store: { encryptedCount(): number } | null, dbPath: string, dataDir: string): Promise<{ sealed: boolean; known: boolean; sign?: string }> {
  if (store) {
    try {
      return { sealed: store.encryptedCount() > 0, known: true };
    } catch {
      /* look below */
    }
  }
  if (!existsSync(dbPath)) return { sealed: false, known: true }; // no store yet: nothing is sealed
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const { sealedRowsExist } = await import("./store/write-lock.js");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 500;");
      return { sealed: sealedRowsExist(db), known: true };
    } finally {
      db.close();
    }
  } catch {
    /* the store cannot be read (no permission, damaged, held): the signs below */
  }
  const sign = sealedSign(dbPath, dataDir);
  return sign ? { sealed: true, known: false, sign } : { sealed: false, known: false };
}

function sealedSign(dbPath: string, dataDir: string): string | null {
  if (existsSync(sealedMarkerPath(dbPath))) return `the marker ${basename(sealedMarkerPath(dbPath))} beside it says its notes are sealed`;
  if (process.env.MONOMEM_KEY_FILE?.trim()) return "MONOMEM_KEY_FILE is set, so it uses an encryption key";
  if (asideKeyFiles(keyPath(dirname(dbPath))).length) return "a key that `encrypt disable` moved aside is beside it";
  try {
    const spools = readdirSync(dataDir).filter((f) => f === SPOOL_FILE || (f.startsWith(SPOOL_FILE + ".") && f.endsWith(".draining")));
    if (spools.some((f) => readFileSync(join(dataDir, f), "utf8").includes('"sealed":"'))) return "the spool already holds sealed events";
  } catch {
    /* no spool */
  }
  return null;
}

/**
 * Record one hook event. Returns quietly in every case; what happened is reported for the tests (and on stderr only).
 */
export async function captureHook(
  event: HookEvent,
  payload: Record<string, unknown>,
  opts: HookOptions = {},
  /** C17: work that needs the same open store (the prompt step), run after the event is stored; its errors stay its own. */
  after?: (store: import("./store.js").Store) => Promise<void>
): Promise<"stored" | "spooled" | "posted" | "skipped" | "dropped"> {
  const env = opts.env ?? process.env;
  const { DATA_DIR, DB_PATH } = await import("./config.js");
  const dataDir = opts.dataDir ?? DATA_DIR;
  const dbPath = opts.dbPath ?? DB_PATH;
  const settings = captureSettings(dataDir, env);
  const ev = normalizeHookInput(event, payload);
  if (!shouldCapture(ev, settings)) return "skipped";
  const { resolveRecallNamespace } = await import("./recall.js");
  const res = await resolveRecallNamespace(ev.cwd);
  // Fail closed like recall: a configured-but-unresolvable namespace records nothing rather than guessing one.
  if (res.kind === "unresolvable") return "skipped";
  const { DEFAULT_NAMESPACE, Store } = await import("./store.js");
  const namespace = res.kind === "resolved" ? res.namespace : DEFAULT_NAMESPACE;
  let store: InstanceType<typeof Store> | null = null;
  let stored = false;
  try {
    if (!existsSync(dbPath)) throw new Error("no database yet");
    store = new Store(dbPath, { noMigrate: true, busyTimeoutMs: HOOK_BUSY_MS, bodyIndex: "off" });
    const { newSession } = recordEvent(store, ev, namespace);
    stored = true;
    if (after) {
      try {
        await after(store);
      } catch (e) {
        process.stderr.write(`monomem hook ${event}: ${(e as Error).message}\n`); // the event itself is stored
      }
    }
    const { distillSession, distillStaleSessions } = await import("./extract.js");
    if (newSession || event === "session-start") {
      drainSpool(store, dataDir);
      distillStaleSessions(store, ev.session_id);
    }
    // pre-compact (R2-05): the context is about to be compacted, so the session so far becomes its (interim) summary now;
    // a later stop / session-end rebuilds the same summary note from the whole session.
    if (event === "stop" || event === "session-end" || event === "pre-compact") {
      const d = distillSession(store, ev.session_id);
      if (d.problem) process.stderr.write(`monomem hook ${event}: ${d.problem} (the event itself is stored)\n`);
    }
    if (event === "session-end") {
      // Optional local model (llm.ts, off unless configured): one call per session; on any failure the summary above stays.
      const { llmConfig, llmSummarize } = await import("./llm.js");
      if (opts.llmInline) await llmSummarize(store, ev.session_id, env);
      else if (llmConfig(env)) spawnLlmSummary(ev.session_id, dbPath, env);
      store.sweepCaptureEvents();
      try {
        store.sweepDecay(); // idle captured rows are archived (never deleted) on the same pass
      } catch (e) {
        process.stderr.write(`monomem hook: decay sweep skipped: ${(e as Error).message}\n`); // the event itself is stored
      }
    }
    return "stored";
  } catch (e) {
    const why = (e as Error).message;
    // A step after the event was stored (the distill, a sweep) failed: the event is kept already, so it is not kept twice.
    if (stored) {
      process.stderr.write(`monomem hook ${event}: ${why} (the event itself is stored)\n`);
      return "stored";
    }
    if (await postCapture(env, { ...ev, namespace })) {
      process.stderr.write(`monomem hook ${event}: ${why}; the event went to the running server\n`);
      return "posted";
    }
    // With a key beside the database the spool line is sealed (S-02b); a key file that cannot be read drops the event
    // rather than writing it in the clear.
    let key: Buffer | null;
    try {
      key = loadKey(dirname(dbPath));
    } catch {
      process.stderr.write(`monomem hook ${event}: ${why}; the event was dropped: the key file cannot be read, and an event is never kept unsealed\n`);
      return "dropped";
    }
    // No key file. On a store with sealed notes that is a missing key, not "encryption off": the event is never kept
    // unsealed (1.5.0 to 1.13.0 spooled it in plain text). A store that cannot be read is taken as sealed only on a sign.
    const state = key ? null : await sealedState(store, dbPath, dataDir);
    if (state?.sealed) {
      if (state.known) markSealed(dbPath); // seen sealed with no key: the marker says so when the database cannot be read later
      const what = state.known ? "this store holds sealed notes and its key file is missing" : `the store could not be read to see whether its notes are sealed, and ${state.sign}`;
      process.stderr.write(`monomem hook ${event}: ${why}; the event was dropped: ${what}, and an event is never kept unsealed\n`);
      return "dropped";
    }
    const spooled = spoolEvent(dataDir, { ...ev, namespace }, key);
    process.stderr.write(`monomem hook ${event}: ${why}; ${spooled ? "keeping the event for later" : "the event was dropped: it could not be kept for later"}\n`);
    return spooled ? "spooled" : "dropped";
  } finally {
    try {
      store?.close();
    } catch {
      /* nothing to close */
    }
  }
}

/**
 * UserPromptSubmit: the prompt step (prompt/step.ts): titles of notes other writers saved since this session's previous
 * prompt, and (MONOMEM_PROMPT_RECALL=on, or the dashboard switch when unset) retired-note and known-fix notices and the top 3 notes for the prompt, inside the
 * same untrusted-data banner as session start, with Monomem's own cost line after it. Uses the store the capture step
 * already opened when there is one (one open per prompt). Same short lock wait as capture; a busy or missing database, an
 * unresolvable namespace, a bad sensitivity cap or any error prints nothing.
 */
async function newNotesHook(payload: Record<string, unknown>, env: NodeJS.ProcessEnv, opts: HookOptions, open?: import("./store.js").Store): Promise<string> {
  try {
    const sid = typeof payload.session_id === "string" ? payload.session_id.slice(0, 200) : "";
    const { DB_PATH, DATA_DIR } = await import("./config.js");
    const dbPath = opts.dbPath ?? DB_PATH;
    if (!sid || (!open && !existsSync(dbPath))) return "";
    const { resolveRecallNamespace, buildHookOutput, newBlockNonce, untrustedBanner, untrustedReminder } = await import("./recall.js");
    const res = await resolveRecallNamespace(typeof payload.cwd === "string" ? payload.cwd : undefined);
    if (res.kind === "unresolvable") return "";
    const { recallCeilingFromEnv } = await import("./sensitivity.js");
    const cap = recallCeilingFromEnv();
    if (cap === null) return "";
    const { Store } = await import("./store.js");
    const { promptStep, promptRecallOn } = await import("./prompt/step.js");
    const { actorStore, stdioWriter } = await import("./actor.js");
    // The session's own writer is only known when the hook's environment names the app (MONOMEM_CLIENT, as the MCP entry does).
    const self = env.MONOMEM_CLIENT?.trim() ? stdioWriter(env).writer : undefined;
    // Overwrite notices need a writer too; Claude Code's own (stdio:claude-code) is known without MONOMEM_CLIENT.
    const selfWriter = (await import("./context-inject.js")).hookSelfWriter(env);
    const store = open ?? new Store(dbPath, { noMigrate: true, busyTimeoutMs: HOOK_BUSY_MS, bodyIndex: "off" });
    try {
      const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
      const run = () =>
        promptStep(store, sid, prompt, {
          ...(res.kind === "resolved" ? { namespace: res.namespace } : {}),
          ...(self ? { notWrittenBy: self, client: self } : {}),
          ...(selfWriter ? { self: selfWriter } : {}),
          recall: promptRecallOn(env, opts.dataDir ?? DATA_DIR),
        });
      const r = cap ? actorStore.run({ label: "", maxSensitivity: cap, canDeclassify: false }, run) : run();
      if (!r.text) return "";
      const nonce = newBlockNonce();
      return buildHookOutput(untrustedBanner(nonce) + r.text + "\n\n" + untrustedReminder(nonce) + (r.cost ? "\n" + r.cost : ""), "UserPromptSubmit");
    } finally {
      if (!open) store.close();
    }
  } catch (e) {
    process.stderr.write(`monomem hook user-prompt: ${(e as Error).message}\n`);
    return "";
  }
}

/** SubagentStart: the pack (prompt/subagent.ts) inside the untrusted-data banner; "" when off, empty or on any problem. */
async function subagentStartHook(payload: Record<string, unknown>, env: NodeJS.ProcessEnv, opts: HookOptions): Promise<string> {
  try {
    const { subagentMemoryOn, subagentPack, agentKind } = await import("./prompt/subagent.js");
    if (!subagentMemoryOn(env)) return "";
    const sid = typeof payload.session_id === "string" ? payload.session_id.slice(0, 200) : "";
    const { DB_PATH } = await import("./config.js");
    const dbPath = opts.dbPath ?? DB_PATH;
    if (!sid || !existsSync(dbPath)) return "";
    const cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
    const { resolveRecallNamespace, newBlockNonce, untrustedBanner, untrustedReminder } = await import("./recall.js");
    const res = await resolveRecallNamespace(cwd);
    if (res.kind === "unresolvable") return "";
    const { recallCeilingFromEnv } = await import("./sensitivity.js");
    const cap = recallCeilingFromEnv();
    if (cap === null) return "";
    const { Store } = await import("./store.js");
    const { actorStore } = await import("./actor.js");
    const store = new Store(dbPath, { noMigrate: true, busyTimeoutMs: HOOK_BUSY_MS, bodyIndex: "off" });
    try {
      const run = (): Promise<string> => subagentPack(store, sid, agentKind(payload.agent_type), { ...(res.kind === "resolved" ? { namespace: res.namespace } : {}), ...(cwd ? { cwd } : {}) });
      const text = cap ? await actorStore.run({ label: "", maxSensitivity: cap, canDeclassify: false }, run) : await run();
      if (!text) return "";
      const nonce = newBlockNonce();
      return JSON.stringify({ hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: untrustedBanner(nonce) + text + "\n\n" + untrustedReminder(nonce) } });
    } finally {
      store.close();
    }
  } catch (e) {
    process.stderr.write(`monomem hook subagent-start: ${(e as Error).message}\n`);
    return "";
  }
}

/** SubagentStop (MONOMEM_SUBAGENT_MEMORY=on): one trail note, on the store capture opened. */
async function subagentStopNote(store: import("./store.js").Store, payload: Record<string, unknown>, env: NodeJS.ProcessEnv): Promise<void> {
  const { subagentMemoryOn, subagentTrail, agentKind } = await import("./prompt/subagent.js");
  if (!subagentMemoryOn(env)) return;
  const sid = typeof payload.session_id === "string" ? payload.session_id.slice(0, 200) : "";
  if (!sid) return;
  const { resolveRecallNamespace } = await import("./recall.js");
  const res = await resolveRecallNamespace(typeof payload.cwd === "string" ? payload.cwd : undefined);
  if (res.kind === "unresolvable") return;
  const message = typeof payload.last_assistant_message === "string" ? payload.last_assistant_message : "";
  subagentTrail(store, sid, agentKind(payload.agent_type), message, res.kind === "resolved" ? res.namespace : undefined);
}

/** Monomem's own line after the session-start context (outside the notes' untrusted block); the output unchanged if it is not hook JSON. */
export function withContextLine(out: string, line: string): string {
  try {
    const o = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: unknown } };
    const h = o.hookSpecificOutput;
    if (!h || typeof h !== "object") return out;
    h.additionalContext = (typeof h.additionalContext === "string" && h.additionalContext ? h.additionalContext + "\n\n" : "") + line;
    return JSON.stringify(o);
  } catch {
    return out;
  }
}

/**
 * The whole hook: returns the text to print on stdout ("" = print nothing). Never throws.
 */
export async function runHook(eventArg: string, stdinText: string, opts: HookOptions = {}): Promise<string> {
  // PreToolUse(Read): advisory file context, not a capture event (the Read itself is recorded by post-tool).
  if (eventArg === "file-context") {
    try {
      const { fileContextHook } = await import("./file-context.js");
      return await fileContextHook(parsePayload(stdinText), opts);
    } catch {
      return "";
    }
  }
  // PreToolUse action guard (opt-in, action-guard.ts): "ask" before a listed action once the session read outside content.
  if (eventArg === "action-guard") {
    try {
      return await (await import("./action-guard.js")).actionGuardHook(parsePayload(stdinText), opts);
    } catch {
      return "";
    }
  }
  // Cursor's sessionStart (cursor.com/docs/hooks): its stdin names the folder as workspace_roots[0], not cwd, and it reads
  // {"additional_context": "..."} back. Same notes and the same capture as session-start; only the envelope differs.
  if (eventArg === "cursor-session-start") return cursorSessionStart(parsePayload(stdinText), opts);
  // SubagentStart (MONOMEM_SUBAGENT_MEMORY=on): a short memory pack for the subagent. Not a capture event.
  if (eventArg === "subagent-start") return subagentStartHook(parsePayload(stdinText), opts.env ?? process.env, opts);
  // The detached child spawnLlmSummary starts: rewrite one session's summary with the local model.
  if (eventArg === "llm-summary") {
    try {
      const sid = parsePayload(stdinText).session_id;
      const { DB_PATH } = await import("./config.js");
      const dbPath = opts.dbPath ?? DB_PATH;
      if (typeof sid !== "string" || !sid || !existsSync(dbPath)) return "";
      const { Store } = await import("./store.js");
      const { llmSummarize } = await import("./llm.js");
      const store = new Store(dbPath, { noMigrate: true, bodyIndex: "off" });
      try {
        await llmSummarize(store, sid, opts.env ?? process.env);
      } finally {
        store.close();
      }
    } catch (e) {
      process.stderr.write(`monomem hook llm-summary: ${(e as Error).message}
`);
    }
    return "";
  }
  const event = (HOOK_EVENTS as readonly string[]).includes(eventArg) ? (eventArg as HookEvent) : null;
  if (!event) {
    process.stderr.write(`monomem hook: unknown event "${eventArg}" (one of ${[...HOOK_EVENTS, "file-context", "subagent-start", "action-guard", "cursor-session-start"].join(", ")}); ignored\n`);
    return "";
  }
  const raw = parsePayload(stdinText);
  // No session_id on stdin: take the agent's own variable (Muse gives MUSE_SESSION_ID, Gemini CLI GEMINI_SESSION_ID).
  const env = opts.env ?? process.env;
  const sid = typeof raw.session_id === "string" && raw.session_id ? raw.session_id : env.MUSE_SESSION_ID || env.GEMINI_SESSION_ID;
  const payload = sid ? { ...raw, session_id: sid } : raw;
  // C17: the prompt step runs on the store capture opened (one open per prompt); when capture did not open one (capture
  // off, a busy or missing database), it opens its own.
  let prompted: string | null = null;
  let rulesLine = "";
  const after =
    event === "session-start"
      ? async (store: import("./store.js").Store): Promise<void> => {
          if (typeof payload.cwd === "string" && payload.cwd) rulesLine = (await import("./rules-watch.js")).rulesWatchLine(store.captureDb(), payload.cwd);
        }
      : event === "user-prompt"
      ? async (store: import("./store.js").Store): Promise<void> => void (prompted = await newNotesHook(payload, env, opts, store))
      : event === "subagent-stop"
        ? async (store: import("./store.js").Store): Promise<void> => subagentStopNote(store, payload, env)
        : undefined;
  // session-start asks git now, in parallel with opening the store (git is ~80 ms of the start-up; 06-F7).
  if (event === "session-start" && typeof payload.cwd === "string" && payload.cwd) void import("./context-inject.js").then((m) => m.prefetchGitSignals(payload.cwd as string)).catch(() => {});
  try {
    await captureHook(event, payload, opts, after);
  } catch (e) {
    process.stderr.write(`monomem hook ${event}: ${(e as Error).message}\n`);
  }
  if (event === "user-prompt") return prompted ?? newNotesHook(payload, env, opts);
  if (event !== "session-start") return "";
  try {
    const { runRecall } = await import("./recall.js");
    const cwd = typeof payload.cwd === "string" ? payload.cwd : undefined;
    const sessionId = typeof payload.session_id === "string" ? payload.session_id.slice(0, 200) : undefined;
    const out = await runRecall({ ...(opts.dbPath ? { dbPath: opts.dbPath } : {}), ...(cwd ? { cwd } : {}), ...(sessionId ? { sessionId } : {}) });
    return rulesLine ? withContextLine(out, rulesLine) : out;
  } catch (e) {
    process.stderr.write(`monomem hook session-start: no notes this time (${(e as Error)?.message ?? String(e)})\n`);
    return '{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":""}}';
  }
}

/** `hook cursor-session-start`: session-start for Cursor, answered in Cursor's shape. Fail-open: "{}" when nothing to add. */
export async function cursorSessionStart(payload: Record<string, unknown>, opts: HookOptions = {}): Promise<string> {
  const roots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
  const cwd = typeof payload.cwd === "string" ? payload.cwd : typeof roots[0] === "string" ? roots[0] : undefined;
  const inner = { ...payload, ...(cwd ? { cwd } : {}), hook_event_name: "SessionStart" };
  let text = "";
  try {
    const out = await runHook("session-start", JSON.stringify(inner), opts);
    const ctx = (parsePayload(out).hookSpecificOutput as { additionalContext?: unknown } | undefined)?.additionalContext;
    text = typeof ctx === "string" ? ctx : "";
  } catch (e) {
    process.stderr.write(`monomem hook cursor-session-start: no notes this time (${(e as Error)?.message ?? String(e)})\n`);
  }
  return text ? JSON.stringify({ additional_context: text }) : "{}";
}
