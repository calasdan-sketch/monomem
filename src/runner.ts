// Monomem command runner: the half that makes remote control actually work.
//
// The note store is a mailbox. On its own, a command note dropped from a
// phone just sits there. This module is the listener that opens the mail:
// it polls a dedicated namespace, verifies each command, claims it so it can
// only ever run once, executes it, and writes the result back as a reply note
// the phone can read.
//
// Threat model is deliberately paranoid: the store is reachable over a public
// Cloudflare tunnel, so ANY note arriving here is treated as hostile input.
// Three independent gates must all pass before a single process is spawned:
//
//   1. SIGNATURE  -- HMAC-SHA256 over the canonical command fields, compared
//                    in constant time. An unsigned or mis-signed note is
//                    ignored. Holding a store write-token is NOT enough to
//                    execute anything; the runner secret is separate.
//   2. FRESHNESS  -- the command must be recent (default 5 min). An attacker
//                    who captures a valid signed note can't replay it tomorrow.
//   3. ALLOWLIST  -- the action must name a pre-declared entry. There is no
//                    "run this string" path: the runner never starts a shell
//                    itself (shell:false), argv is built from the allowlist,
//                    and any caller-supplied parameter must match that
//                    action's own regex. Entries that point at a shell
//                    interpreter (cmd, powershell, pwsh, .bat/.cmd) are only
//                    accepted when their parameters cannot carry shell
//                    metacharacters. An unknown action is refused IN WRITING
//                    so the phone sees the refusal instead of silence.
//
// Everything below the gates is about not lying to the operator. Which notes
// have been handled is tracked in the runner's LOCAL ledger, never in a tag a
// store writer could set; results and the heartbeat are HMAC-signed with the
// runner secret (domain-separated from command signing) so the phone can tell
// a real answer from one forged by someone holding only a store token; and a
// heartbeat note says whether this loop is alive at all -- so "no reply" can
// be told apart from "PC is asleep".

import { execFile } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual, createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, unlinkSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { PROJECT_ROOT } from "./config.js";
import { audit } from "./security.js";
import { Store, ValidationError, type NoteRecord } from "./store.js";
import { pollTasks } from "./runner-tasks.js";
import { heartbeatTitle, pruneStaleHeartbeats } from "./liveness.js";
import { envRunnerId, envRunnerTaskNamespace } from "./task-core.js";

// ---- Tunables (all overridable by env; defaults are the safe end) ----------
/**
 * The runner's number settings: the variable, its default, and the range it must be in (whole numbers only). A value that is
 * not, such as "5min", used to become NaN, and a NaN freshness window switched the freshness check off. Now the default is
 * used in its place and main() refuses to start, naming the variable (never its value).
 */
const NUMBER_SETTINGS = {
  pollMs: ["MONOMEM_RUNNER_POLL_MS", 30_000, 1_000, 3_600_000],
  freshnessMs: ["MONOMEM_RUNNER_FRESHNESS_MS", 300_000, 5_000, 3_600_000],
  timeoutMs: ["MONOMEM_RUNNER_TIMEOUT_MS", 120_000, 1_000, 86_400_000],
  heartbeatMs: ["MONOMEM_RUNNER_HEARTBEAT_MS", 180_000, 1_000, 86_400_000],
  maxRejectsPerPoll: ["MONOMEM_RUNNER_MAX_REJECTS_PER_POLL", 200, 1, 100_000],
  maxPerPoll: ["MONOMEM_RUNNER_MAX_PER_POLL", 10, 1, 10_000],
  maxPerWindow: ["MONOMEM_RUNNER_MAX_PER_WINDOW", 60, 1, 1_000_000],
  windowMs: ["MONOMEM_RUNNER_WINDOW_MS", 600_000, 1_000, 86_400_000],
  retentionDays: ["MONOMEM_RUNNER_RETENTION_DAYS", 30, 0, 36_500],
  pruneEveryMs: ["MONOMEM_RUNNER_PRUNE_EVERY_MS", 3_600_000, 1_000, 604_800_000],
} as const;
export type RunnerNumber = keyof typeof NUMBER_SETTINGS;

/** The number settings read from `env`: each value (its default when unset or not valid), and one line per invalid one. */
export function runnerNumbers(env: NodeJS.ProcessEnv): { values: Record<RunnerNumber, number>; errors: string[] } {
  const values = {} as Record<RunnerNumber, number>;
  const errors: string[] = [];
  for (const [k, [name, def, min, max]] of Object.entries(NUMBER_SETTINGS) as Array<[RunnerNumber, readonly [string, number, number, number]]>) {
    const raw = (env[name] ?? "").trim();
    const n = raw === "" ? def : Number(raw);
    if (Number.isInteger(n) && n >= min && n <= max) {
      values[k] = n;
      continue;
    }
    values[k] = def;
    const unit = name.endsWith("_MS") ? " (milliseconds)" : name.endsWith("_DAYS") ? " (days)" : "";
    errors.push(`${name} must be a whole number from ${min} to ${max}${unit}, and it is set to something else`);
  }
  return { values, errors };
}
const NUMBERS = runnerNumbers(process.env);
/** What is wrong with the runner's number settings ([] when nothing): main() refuses to start until it is fixed. */
export const RUNNER_SETTING_ERRORS: readonly string[] = NUMBERS.errors;

export const RUNNER = {
  /** Namespace watched for inbound command notes. */
  namespace: process.env.MONOMEM_RUNNER_NAMESPACE || "commands",
  /** Namespace results are written to. */
  resultsNamespace: process.env.MONOMEM_RUNNER_RESULTS_NAMESPACE || "results",
  /** Milliseconds between polls. */
  pollMs: NUMBERS.values.pollMs,
  /** How old a signed command may be and still run. Replay defense. */
  freshnessMs: NUMBERS.values.freshnessMs,
  /** Hard ceiling on any single command's runtime. */
  timeoutMs: NUMBERS.values.timeoutMs,
  /** Heartbeat note refresh interval. */
  heartbeatMs: NUMBERS.values.heartbeatMs,
  /** Max characters of stdout/stderr kept in a result note. */
  outputChars: 20_000,
  /** Max command ids remembered in the replay ledger. */
  ledgerMax: 5_000,
  /** Max note ids remembered as already examined (rejected or handled). */
  seenMax: 20_000,
  /**
   * Most notes that FAIL verification examined in one poll pass. Junk costs
   * a ledger entry and a store write each, so it is bounded; it never counts
   * against the execution budget below.
   */
  maxRejectsPerPoll: NUMBERS.values.maxRejectsPerPoll,
  /** Most VERIFIED commands executed in a single poll pass. Overflow waits, not lost. */
  maxPerPoll: NUMBERS.values.maxPerPoll,
  /** Flood ceiling: most commands executed per rolling window. */
  maxPerWindow: NUMBERS.values.maxPerWindow,
  windowMs: NUMBERS.values.windowMs,
  /** Delete handled commands and results older than this. 0 disables. */
  retentionDays: NUMBERS.values.retentionDays,
  /**
   * Namespace whose approved COMMAND TASKS this runner executes (see
   * runner-tasks.ts). Empty = command tasks are off (the default). Must be
   * set explicitly: a task only ever runs if it lives in exactly this
   * namespace, is addressed to this runner, and carries a valid admin approval.
   */
  taskNamespace: envRunnerTaskNamespace(),
  /** Minimum gap between prune sweeps, regardless of heartbeat rate. */
  pruneEveryMs: NUMBERS.values.pruneEveryMs,
};

/** How far ahead of this PC's clock a signed command may be dated and still verify (clocks differ a little). */
export const FUTURE_SKEW_MS = 60_000;

/**
 * How long after its issued time the replay ledger keeps a command id, and how long the lost-record guard lasts: the
 * freshness window, plus one minute (FUTURE_SKEW_MS). A command passes the freshness check only until its issued time plus
 * the freshness window; the extra minute is a safety margin for the ledger, and for the guard it covers commands issued in
 * the minute after the restart, which it refuses (see Ledger).
 */
export function validitySpanMs(freshnessMs: number = RUNNER.freshnessMs): number {
  return freshnessMs + FUTURE_SKEW_MS;
}

/** Reserved action name: ask the PC what it is allowed to do. */
export const INTROSPECT_ACTION = "__actions";

export const CLAIMED_TAG = "claimed";
export const RESULT_TAG = "result";

// ---- Command shape ---------------------------------------------------------

export interface CommandEnvelope {
  /** Signed-format version. Only 2 is accepted. */
  v: 2;
  cmd_id: string;
  action: string;
  params?: Record<string, string>;
  /**
   * Optional machine name this command is for. Empty = any listener. If you
   * ever run a second runner against the same store, this is what stops the
   * wrong PC answering -- and because it is inside the signature, an attacker
   * cannot re-point a captured command at a different machine.
   */
  target?: string;
  issued_at: string;
  nonce: string;
  sig: string;
}

/** This machine's runner name, matched against a command's `target`. */
export function runnerId(): string {
  return envRunnerId();
}

export interface AllowEntry {
  /** Executable to run. Never passed through a shell. */
  file: string;
  /** Fixed arguments, always applied. */
  args?: string[];
  /**
   * Caller-supplied parameters this action accepts. Each maps to a regex the
   * value MUST fully match. A parameter not declared here is rejected -- this
   * is what stops `--upload-pack=...`-style argument injection through an
   * otherwise innocent action.
   */
  params?: Record<string, string>;
  /** Where the params land in argv, as `{name}` placeholders. */
  paramArgs?: string[];
  cwd?: string;
  timeoutMs?: number;
  description?: string;
}

export type Allowlist = Record<string, AllowEntry>;

// ---- Gate 1: signature -----------------------------------------------------

/** Command signing format. v1 (k=v&k=v joined text) was ambiguous; gone. */
export const COMMAND_FORMAT = 2;
/** Domain-separation prefixes: a result signature can never pass as a command one. */
export const COMMAND_DOMAIN = "monomem-cmd-v2";
export const RESULT_DOMAIN = "monomem-result-v1";

/**
 * Deterministic JSON: object keys sorted, no whitespace, undefined members
 * dropped. MUST stay byte-identical to canonicalJson() in docs/signer.js
 * (test/signer-parity.test.ts enforces it).
 */
export function canonicalJson(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(canonicalJson).join(",") + "]";
  const o = v as Record<string, unknown>;
  return (
    "{" +
    Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + canonicalJson(o[k]))
      .join(",") +
    "}"
  );
}

/** C0 controls and DEL. Rejected in every signed command field. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function hasControlChars(cmd: Omit<CommandEnvelope, "sig" | "v">): boolean {
  const strs = [cmd.cmd_id, cmd.action, cmd.target ?? "", cmd.issued_at, cmd.nonce];
  for (const [k, val] of Object.entries(cmd.params ?? {})) strs.push(k, val);
  return strs.some((x) => CONTROL_CHARS.test(x));
}

/**
 * Canonical bytes that get signed: a domain prefix, then canonical JSON of
 * the command fields (sig excluded). JSON escaping makes every field
 * unambiguous -- no value can impersonate a separator.
 */
export function canonicalString(cmd: Omit<CommandEnvelope, "sig" | "v">): string {
  return (
    COMMAND_DOMAIN +
    "\n" +
    canonicalJson({
      v: COMMAND_FORMAT,
      cmd_id: cmd.cmd_id,
      action: cmd.action,
      params: cmd.params ?? {},
      target: cmd.target ?? "",
      issued_at: cmd.issued_at,
      nonce: cmd.nonce,
    })
  );
}

export function signCommand(secret: string, cmd: Omit<CommandEnvelope, "sig" | "v">): string {
  return createHmac("sha256", secret).update(canonicalString(cmd), "utf8").digest("hex");
}

/** Constant-time hex compare; hashed first so length never leaks via timing. */
function sigEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a, "utf8").digest();
  const hb = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(ha, hb);
}

// ---- Signed results and heartbeat ------------------------------------------
// A store token lets anyone write into `results` and `runner`. Without a
// signature they could post "result <id>: ok" for a command that never ran,
// or keep a dead PC looking alive. So every body the runner writes carries an
// HMAC over its canonical JSON, under a prefix commands never use.

export type SignedKind = "result" | "heartbeat";

function resultMac(secret: string, payload: Record<string, unknown>): string {
  return createHmac("sha256", secret)
    .update(RESULT_DOMAIN + "\n" + canonicalJson(payload), "utf8")
    .digest("hex");
}

/** Return the note body for a signed result/heartbeat payload. */
export function signedBody(
  secret: string,
  kind: SignedKind,
  payload: Record<string, unknown>
): string {
  // Round-trip through JSON first so what is signed is exactly what a reader
  // will parse back (undefined dropped, NaN -> null, and so on).
  const clean = JSON.parse(JSON.stringify({ ...payload, kind })) as Record<string, unknown>;
  delete clean.sig;
  return JSON.stringify({ ...clean, sig: resultMac(secret, clean) }, null, 2);
}

export type ResultVerify =
  | { ok: true; kind: SignedKind; payload: Record<string, unknown> }
  | { ok: false; reason: string };

/** Check a result or heartbeat note body against the runner secret. */
export function verifyResult(secret: string, body: string): ResultVerify {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { ok: false, reason: "body is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "body is not an object" };
  }
  const { sig, ...rest } = parsed as Record<string, unknown>;
  if (typeof sig !== "string" || !sig) return { ok: false, reason: "not signed" };
  if (rest.kind !== "result" && rest.kind !== "heartbeat") {
    return { ok: false, reason: "unknown kind" };
  }
  if (!sigEqual(resultMac(secret, rest), sig)) return { ok: false, reason: "bad signature" };
  return { ok: true, kind: rest.kind, payload: rest };
}

// ---- Verification pipeline -------------------------------------------------

export type VerifyResult =
  | { ok: true; cmd: CommandEnvelope }
  | {
      ok: false;
      reason: string;
      /**
       * True only when the signature checked out and a later gate failed
       * (stale, future-dated). Only then is the reason worth writing back:
       * anything unauthenticated gets silence, never an oracle reply.
       */
      authenticated: boolean;
      cmd_id?: string;
      cmd?: CommandEnvelope;
      /** Which later gate failed, for an authenticated command: decides the result's `ran` (see resultRan). */
      late?: "stale" | "future" | "bad-time";
    };

/**
 * Parse + verify a note body. Returns a plain reason string on failure so the
 * caller can write it back to the operator rather than failing silently.
 */
export function verifyCommand(
  secret: string,
  body: string,
  now: number = Date.now(),
  freshnessMs: number = RUNNER.freshnessMs
): VerifyResult {
  const reject = (reason: string): VerifyResult => ({ ok: false, reason, authenticated: false });
  // A freshness window that is not a positive number would let any old command through: refuse everything instead.
  if (!(Number.isFinite(freshnessMs) && freshnessMs > 0)) return reject("the runner's freshness setting is not a valid number");
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return reject("body is not valid JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return reject("body is not a command object");
  }
  const c = parsed as Partial<CommandEnvelope> & { v?: unknown };
  if (c.v !== COMMAND_FORMAT) {
    return reject("unsupported command format (reload the signing page)");
  }
  for (const field of ["cmd_id", "action", "issued_at", "nonce", "sig"] as const) {
    if (typeof c[field] !== "string" || !c[field]) {
      return reject(`missing or empty field: ${field}`);
    }
  }
  if (c.target !== undefined && typeof c.target !== "string") {
    return reject("target must be a string");
  }
  if (c.params !== undefined) {
    if (!c.params || typeof c.params !== "object" || Array.isArray(c.params)) {
      return reject("params must be an object of string values");
    }
    for (const [k, v] of Object.entries(c.params)) {
      if (typeof v !== "string") return reject(`param "${k}" must be a string`);
    }
  }

  const cmd = c as CommandEnvelope;
  if (hasControlChars(cmd)) return reject("control characters are not allowed");

  // Signature BEFORE freshness: never let unauthenticated input steer control
  // flow any further than it has to.
  const expected = signCommand(secret, cmd);
  if (!sigEqual(expected, cmd.sig)) return reject("bad signature");

  const late = (reason: string, code: "stale" | "future" | "bad-time"): VerifyResult => ({
    ok: false,
    reason,
    authenticated: true,
    cmd_id: cmd.cmd_id,
    cmd,
    late: code,
  });
  const issued = Date.parse(cmd.issued_at);
  if (!Number.isFinite(issued)) return late("issued_at is not a valid timestamp", "bad-time");
  const age = now - issued;
  // Reject clearly-future timestamps too (small skew allowance), otherwise a
  // command dated next year would stay replayable forever.
  if (age > freshnessMs) return late(`command is stale (${Math.round(age / 1000)}s old)`, "stale");
  if (age < -FUTURE_SKEW_MS) return late("issued_at is in the future", "future");

  return { ok: true, cmd };
}

// ---- Gate 3: allowlist -----------------------------------------------------

export type ResolveResult =
  | { ok: true; file: string; args: string[]; cwd?: string; timeoutMs: number }
  | { ok: false; reason: string };

/**
 * Characters cmd.exe / PowerShell treat as syntax. A program in that family
 * re-parses its own command line, so shell:false alone does not keep a value
 * like `x & del /q *` inert.
 */
export const SHELL_META = ["&", "|", "<", ">", "^", "%", '"', "'", "`", ";", "!", "(", ")", "\n", "\r"];

/** Basename of a Windows or POSIX path, lowercased, trailing dots/spaces dropped. */
function exeBase(file: string): string {
  return (file.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/[. ]+$/, "");
}

/** True when `file` is cmd/powershell/pwsh (any path, any case) or a batch file. */
export function isShellInterpreter(file: string): boolean {
  const base = exeBase(file);
  if (/\.(bat|cmd)$/.test(base)) return true;
  return ["cmd", "powershell", "pwsh"].includes(base.replace(/\.(exe|com)$/, ""));
}

/** Absolute on either Windows (C:\..., \\server\...) or POSIX (/...). */
function isAbsolutePath(file: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(file) || file.startsWith("\\\\") || posix.isAbsolute(file);
}

/** Probe strings: does `re` accept any of these, each holding `c`? */
function acceptsChar(re: RegExp, c: string): boolean {
  const probes = [c, c + c, `a${c}`, `${c}a`, `a${c}a`, `0${c}0`, `A${c}A`, `-${c}-`, `a ${c} a`];
  return probes.some((p) => re.test(p));
}

/**
 * Check every entry; drop the unsafe ones with a reason. Rules:
 *  - `file` must be an absolute path, except bare `cmd` / `cmd.exe` on an
 *    entry that takes no parameters (the PATH lookup is the only risk there).
 *  - a shell-interpreter entry (cmd, powershell, pwsh, .bat/.cmd) is refused
 *    if any param pattern accepts a shell metacharacter (see SHELL_META).
 */
export function validateAllowlist(raw: Record<string, unknown>): {
  allow: Allowlist;
  errors: string[];
} {
  const allow: Allowlist = {};
  const errors: string[] = [];
  for (const [name, val] of Object.entries(raw)) {
    const e = val as AllowEntry;
    const fail = (why: string): void => void errors.push(`"${name}": ${why}`);
    if (!e || typeof e !== "object" || Array.isArray(e) || typeof e.file !== "string" || !e.file) {
      fail("needs a `file` string");
      continue;
    }
    const strArr = (x: unknown): boolean =>
      x === undefined || (Array.isArray(x) && x.every((y) => typeof y === "string"));
    if (!strArr(e.args) || !strArr(e.paramArgs)) {
      fail("`args` and `paramArgs` must be arrays of strings");
      continue;
    }
    const params = e.params ?? {};
    if (typeof params !== "object" || Array.isArray(params) ||
        Object.values(params).some((x) => typeof x !== "string")) {
      fail("`params` must map names to regex strings");
      continue;
    }
    const takesParams = Object.keys(params).length > 0 || (e.paramArgs?.length ?? 0) > 0;
    const bareCmd = ["cmd", "cmd.exe"].includes(e.file.toLowerCase());
    if (!isAbsolutePath(e.file) && !(bareCmd && !takesParams)) {
      fail(`file "${e.file}" must be an absolute path`);
      continue;
    }
    if (isShellInterpreter(e.file)) {
      let bad = "";
      for (const [pname, pattern] of Object.entries(params)) {
        let re: RegExp;
        try {
          re = new RegExp(`^(?:${pattern})$`);
        } catch {
          bad = `pattern for "${pname}" is not a valid regex`;
          break;
        }
        const hit = SHELL_META.find((c) => acceptsChar(re, c));
        if (hit !== undefined) {
          bad = `runs a shell interpreter and the pattern for "${pname}" accepts ${JSON.stringify(hit)}`;
          break;
        }
      }
      if (bad) {
        fail(bad);
        continue;
      }
    }
    allow[name] = e;
  }
  return { allow, errors };
}

/** Turn an allowed action + validated params into a concrete argv. */
export function resolveAction(
  allow: Allowlist,
  action: string,
  params: Record<string, string> = {}
): ResolveResult {
  const entry = allow[action];
  if (!entry) {
    const known = Object.keys(allow).sort().join(", ") || "(none configured)";
    return { ok: false, reason: `action "${action}" is not allowed. Allowed actions: ${known}` };
  }

  const declared = entry.params ?? {};
  for (const name of Object.keys(params)) {
    if (!(name in declared)) {
      return { ok: false, reason: `action "${action}" does not accept a parameter named "${name}"` };
    }
  }
  for (const [name, pattern] of Object.entries(declared)) {
    const value = params[name];
    if (value === undefined) {
      return { ok: false, reason: `action "${action}" requires parameter "${name}"` };
    }
    // Anchored on both ends: a pattern like \w+ must match the WHOLE value,
    // so "repo; rm -rf /" can't sneak through on a partial match.
    let re: RegExp;
    try {
      re = new RegExp(`^(?:${pattern})$`);
    } catch {
      return { ok: false, reason: `allowlist for "${action}" has an invalid pattern for "${name}"` };
    }
    if (!re.test(value)) {
      return { ok: false, reason: `parameter "${name}" does not match the allowed pattern` };
    }
    // Belt and braces behind the loader's pattern probe: a program that
    // re-parses its command line never receives a metacharacter, whatever
    // the pattern says.
    if (isShellInterpreter(entry.file) && SHELL_META.some((c) => value.includes(c))) {
      return { ok: false, reason: `parameter "${name}" contains a character the shell would interpret` };
    }
  }

  const args = [...(entry.args ?? [])];
  for (const tpl of entry.paramArgs ?? []) {
    args.push(tpl.replace(/\{(\w+)\}/g, (_m, k: string) => params[k] ?? ""));
  }

  return {
    ok: true,
    file: entry.file,
    args,
    cwd: entry.cwd,
    timeoutMs: entry.timeoutMs ?? RUNNER.timeoutMs,
  };
}

/** Load the allowlist from env or disk. Missing file = no actions allowed. */
export function loadAllowlist(): Allowlist {
  const raw =
    process.env.MONOMEM_RUNNER_ALLOW ||
    (() => {
      const p = join(PROJECT_ROOT, "data", "runner-allow.json");
      return existsSync(p) ? readFileSync(p, "utf8") : "";
    })();
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const { allow, errors } = validateAllowlist(parsed as Record<string, unknown>);
    for (const err of errors) console.error(`[monomem:runner] allowlist entry refused: ${err}`);
    return allow;
  } catch {
    console.error("[monomem:runner] ignoring allowlist: not valid JSON");
    return {};
  }
}

// ---- Local ledger ----------------------------------------------------------
// The runner's own record of what it has done, kept on the PC and never in the
// store. Two lists:
//   - command ids already executed (replay defense: the same cmd_id arriving
//     again as a NEW note is refused);
//   - note ids already examined (handled, refused or rejected), so neither a
//     finished command nor a junk note is re-read every poll.
// This is the source of truth for "claimed". A `claimed` tag is still added to
// the note as a hint for people and for pruning, but a store writer setting
// that tag can no longer stop a command running.
//
// How long a command id is kept: a command passes the freshness check until its issued time plus the freshness window; the
// ledger keeps its id one minute longer (validitySpanMs), as a safety margin. It stores each command's issued time and works
// the end out with the settings of now, so a freshness window raised later keeps old ids longer too. The count cap (max) only
// drops ids past their end, oldest first; when every id it holds could still pass, a new command note is refused (refusal,
// "full") instead of forgetting one. That needs the flood limits loosened a lot (MONOMEM_RUNNER_MAX_PER_WINDOW or
// MONOMEM_RUNNER_MAX_PER_POLL raised, MONOMEM_RUNNER_WINDOW_MS or MONOMEM_RUNNER_POLL_MS lowered) or the freshness window
// raised a lot. Approved command tasks are recorded too; a task is single-use in the store already, so its id is kept even
// past the cap rather than refused.
//
// A lost record: when the file is missing or unreadable at start, nothing says which commands already ran, and the store
// cannot tell either (the runner never reads its result notes back, and a token holder can delete them). So for one span
// after that start, every command issued before start + FUTURE_SKEW_MS is refused ("lost"): a command that ran before the
// restart was issued before then (at most FUTURE_SKEW_MS ahead of the clock it ran by), and it is stale before the guard
// ends. Refused ids are recorded, so a copy is refused too. The guard is written to the file, so a second restart inside the
// span keeps it. A guard that ends more than one span from now (written while the clock was ahead) is replaced by one from
// now, the safe side. The very first start counts as a lost record.
//
// Saving is atomic (a temp file, fsync, rename) and fails closed: when the record cannot be saved (a full disk, or on
// Windows a sync tool or a virus scanner holding the file), the command is refused in a signed result note, never run. The
// audit history is not here: it is in the audit log and the result notes.

/** Why the ledger will not take a command now (see Ledger.refusal); `code` goes to the audit log. */
export interface LedgerRefusal {
  code: "ledger-lost" | "ledger-full";
  reason: string;
  /** When a new command would no longer be refused for this reason (ms): the result's `resend_after`. A full record says it
   * after the refused id took its slot (processNote, Ledger.roomAt). */
  resendAfter?: number;
}

interface LedgerEntry {
  /** The command's issued time (ms): its id is kept until this plus validitySpanMs(). */
  issued: number;
  /** Refused by the lost-record guard, never run. */
  refused?: true;
}

const iso = (ms: number): string => new Date(ms).toISOString();

let renameFile: (from: string, to: string) => void = renameSync;
/** Tests only: stand in for the rename that puts a saved record in place (undefined restores the real one). */
export function setLedgerRename(f: ((from: string, to: string) => void) | undefined): void {
  renameFile = f ?? renameSync;
}
const sleepMs = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
let waitBetweenTries: (ms: number) => void = sleepMs;
/** Tests only: stand in for the wait between rename tries, so a test counts the waits (undefined restores the real one). */
export function setLedgerWait(f: ((ms: number) => void) | undefined): void {
  waitBetweenTries = f ?? sleepMs;
}
/** The waits between tries of a rename the file system refused as busy (ms): about a second in all. */
const RENAME_WAITS = [50, 100, 150, 250, 450];
/**
 * Put the saved record in place. On Windows a virus scanner, an indexer or a sync tool can hold the file for a moment, and
 * the rename fails with EPERM, EACCES or EBUSY: try again for about a second before the save counts as failed. `retry:
 * false` tries once (the record's saves after one failed like that, in the same poll: Ledger.flush).
 */
function renameRetry(from: string, to: string, retry: boolean): void {
  for (let i = 0; ; i++) {
    try {
      return renameFile(from, to);
    } catch (e) {
      if (!retry || i >= RENAME_WAITS.length || !/^(?:EPERM|EACCES|EBUSY)$/.test(String((e as NodeJS.ErrnoException).code ?? ""))) throw e;
      waitBetweenTries(RENAME_WAITS[i]);
    }
  }
}

/** Flush a folder's entry for a renamed file to disk (POSIX; best effort). */
function syncDir(dir: string): void {
  if (process.platform === "win32") return;
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* best effort: the file itself was fsynced before the rename */
  }
}

export class Ledger {
  /** Executed (or guard-refused) command ids, oldest first. */
  private cmds = new Map<string, LedgerEntry>();
  private notes: number[] = [];
  private noteSet = new Set<number>();
  private dirty = false;
  /** Set when the file was missing or unreadable at start: see refusal(). */
  private lost: { from: number; until: number } | null = null;
  /** The error code of the last save that failed ("" after a good one). */
  lastWriteError = "";
  /**
   * A save failed in this poll (after its retries): the next saves try once, so a held file costs about a second per poll,
   * not per save. Still fail closed: a save that fails refuses its command. startPoll() clears it.
   */
  private failedThisPoll = false;
  constructor(
    private path: string,
    private max = RUNNER.ledgerMax,
    private noteMax = RUNNER.seenMax,
    now: number = Date.now()
  ) {
    let readable = false;
    try {
      if (existsSync(path)) {
        const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
        // Legacy format: a bare array of command ids.
        const obj = Array.isArray(raw) ? { cmds: raw } : (raw as { cmds?: unknown; issued?: unknown; refused?: unknown; notes?: unknown; lost?: unknown } | null);
        if (obj && typeof obj === "object" && Array.isArray(obj.cmds)) {
          readable = true;
          // A file without issued times (an older runner wrote it) keeps each id one full span from now: the safe side.
          const issued = Array.isArray(obj.issued) && obj.issued.length === obj.cmds.length ? obj.issued : null;
          const refused = new Set(Array.isArray(obj.refused) ? obj.refused.filter((x): x is string => typeof x === "string") : []);
          obj.cmds.forEach((id, i) => {
            if (typeof id !== "string" || this.cmds.has(id)) return;
            const t = issued ? Number(issued[i]) : NaN;
            this.cmds.set(id, { issued: Number.isFinite(t) && t > 0 ? t : now, ...(refused.has(id) ? { refused: true as const } : {}) });
          });
          if (Array.isArray(obj.notes)) {
            this.notes = obj.notes.filter((x): x is number => Number.isInteger(x));
            this.noteSet = new Set(this.notes);
          }
          const g = obj.lost as { from?: unknown; until?: unknown } | null | undefined;
          const from = Number(g?.from);
          const until = Number(g?.until);
          if (g && typeof g === "object" && Number.isFinite(from) && Number.isFinite(until) && until > now) {
            if (until - now > validitySpanMs()) {
              // Written while the clock was ahead: kept as it is, it would refuse commands for as long as the clock was off.
              this.lost = { from: now, until: now + validitySpanMs() };
              this.dirty = true;
            } else this.lost = { from, until };
          }
        }
      }
    } catch {
      readable = false; // a damaged ledger must not stop the runner: it starts with the guard below
    }
    if (!readable) {
      this.lost = { from: now, until: now + validitySpanMs() };
      this.dirty = true;
    }
    if (this.dirty) this.flush(); // written now, so a second restart inside the span keeps the guard
  }
  has(id: string): boolean {
    return this.cmds.has(id);
  }
  /** A new poll begins (pollOnce): a save tries again for about a second if the file is held. */
  startPoll(): void {
    this.failedThisPoll = false;
  }
  /** Whether a recorded id was refused by the lost-record guard (it never ran). */
  wasRefused(id: string): boolean {
    return this.cmds.get(id)?.refused === true;
  }
  /** The start-up guard after a lost record (null when there is none, or it has run out: then it is dropped for good). */
  guard(now: number = Date.now()): { from: number; until: number } | null {
    if (this.lost && now >= this.lost.until) {
      this.lost = null;
      this.dirty = true;
    }
    return this.lost;
  }
  /** When an id may go: its command's issued time plus the span, with the settings of now. */
  private endOf(e: LedgerEntry): number {
    return e.issued + validitySpanMs();
  }
  /** Forget ids that can no longer verify, oldest first, only while over the cap. One that still can is never dropped. */
  private trim(now: number): void {
    let over = this.cmds.size - this.max + 1; // room for one more
    if (over <= 0) return;
    for (const [id, e] of this.cmds) {
      if (over <= 0) break;
      if (this.endOf(e) <= now) {
        this.cmds.delete(id);
        over--;
        this.dirty = true;
      }
    }
  }
  /**
   * Why a command issued at `issuedMs` may not run now, or null when it may. "lost": the record was missing or unreadable at
   * start (see above). "full": every id the ledger holds could still verify, so taking one more would mean forgetting one.
   */
  refusal(issuedMs: number, now: number = Date.now()): LedgerRefusal | null {
    const g = this.guard(now);
    if (g && (!Number.isFinite(issuedMs) || issuedMs < g.from + FUTURE_SKEW_MS)) {
      return {
        code: "ledger-lost",
        reason:
          `this PC's record of the commands it has run was missing or unreadable when the runner started (${iso(g.from)}), so a command sent ` +
          `before then, or within a minute after, cannot be told apart from one it already ran. It was not run. If you sent it before the ` +
          `restart, look for an earlier result for this command; otherwise send it again after ${iso(g.from + FUTURE_SKEW_MS)} (this rule ends at ${iso(g.until)}).`,
        resendAfter: g.from + FUTURE_SKEW_MS,
      };
    }
    this.trim(now);
    if (this.cmds.size >= this.max) {
      return {
        code: "ledger-full",
        reason:
          `the runner's replay record is full: all ${this.cmds.size} command ids it holds could still be replayed (each is kept until ` +
          `${Math.round(validitySpanMs() / 1000)} s after its issued time), and it will not forget one. The command was not run. Send it again in a ` +
          `few minutes, or lower MONOMEM_RUNNER_MAX_PER_WINDOW or MONOMEM_RUNNER_FRESHNESS_MS.`,
      };
    }
    return null;
  }
  /** When the record has room for one more, if nothing else comes in: the end of the last id that must go first. */
  roomAt(): number | undefined {
    const ends = [...this.cmds.values()].map((e) => this.endOf(e)).sort((a, b) => a - b);
    const last = this.cmds.size - this.max; // 0-based: this many ids, plus one, must go
    return last >= 0 && last < ends.length ? ends[last] : undefined;
  }
  /**
   * Record a command id before it runs (`refused`: one the lost-record guard refused) and save at once. Kept until `issuedMs`
   * plus the span. Over the cap it drops only ids that can no longer verify. Returns false when the record could not be
   * saved (lastWriteError says why): the command must not run then. Its id is kept anyway, marked refused, so a copy is
   * refused too, and the next save that works writes it down. (Until one does, only this process knows it: a restart before
   * then could run the command once, so its result says to wait until it can no longer verify before sending it again.)
   */
  add(id: string, issuedMs?: number, now: number = Date.now(), refused = false): boolean {
    const issued = issuedMs !== undefined && Number.isFinite(issuedMs) ? issuedMs : now;
    const before = this.cmds.get(id);
    if (!before) this.trim(now);
    const entry: LedgerEntry = { issued: Math.max(before?.issued ?? 0, issued), ...((before ? before.refused : refused) ? { refused: true as const } : {}) };
    this.cmds.set(id, entry);
    this.dirty = true;
    if (this.flush()) return true;
    if (!before) this.cmds.set(id, { issued: entry.issued, refused: true }); // it will not run: kept as refused
    return false;
  }
  hasNote(id: number): boolean {
    return this.noteSet.has(id);
  }
  /** Record an examined note id. Persisted on the next flush(). */
  markNote(id: number): void {
    if (this.noteSet.has(id)) return;
    this.noteSet.add(id);
    this.notes.push(id);
    while (this.notes.length > this.noteMax) this.noteSet.delete(this.notes.shift()!);
    this.dirty = true;
  }
  /** Save the record if it changed: a temp file, fsync, then a rename over the old one (atomic). false when that failed. */
  flush(): boolean {
    if (!this.dirty) return true;
    const ids = [...this.cmds.keys()];
    const data = JSON.stringify({
      cmds: ids,
      issued: ids.map((id) => this.cmds.get(id)!.issued),
      refused: ids.filter((id) => this.cmds.get(id)!.refused),
      notes: this.notes,
      ...(this.lost ? { lost: this.lost } : {}),
    });
    const tmp = `${this.path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeFileSync(fd, data);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameRetry(tmp, this.path, !this.failedThisPoll);
    } catch (e) {
      this.failedThisPoll = true;
      this.lastWriteError = String((e as NodeJS.ErrnoException).code ?? "error").replace(/[^A-Z0-9_]/gi, "").slice(0, 20) || "error";
      try {
        unlinkSync(tmp);
      } catch {
        /* nothing was written */
      }
      return false;
    }
    this.lastWriteError = "";
    this.failedThisPoll = false;
    this.dirty = false;
    syncDir(dirname(this.path));
    return true;
  }
}

// ---- Single instance lock --------------------------------------------------

/** True if a process with this pid is alive (signal 0 = existence probe). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Take the runner lock. A stale lock (owner process gone) is reclaimed rather
 * than wedging the loop forever after an unclean shutdown.
 */
export function acquireLock(path: string): boolean {
  try {
    if (existsSync(path)) {
      const pid = Number(readFileSync(path, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0 && pidAlive(pid)) return false;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, String(process.pid));
    return true;
  } catch {
    return false;
  }
}

export function releaseLock(path: string): void {
  try {
    if (existsSync(path) && readFileSync(path, "utf8").trim() === String(process.pid)) {
      unlinkSync(path);
    }
  } catch {
    /* ignore */
  }
}

// ---- Output handling -------------------------------------------------------

export function truncate(s: string, max = RUNNER.outputChars): string {
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n...[truncated ${s.length - max} chars]`;
}

export interface ExecOutcome {
  exit_code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  duration_ms: number;
  timed_out: boolean;
  /** Whether the program ran: "yes" (it ended by itself), "no" (it could not be started), "maybe" (it was stopped part way). */
  ran: Ran;
}

/**
 * `ran` on every signed result (docs/RUNNER.md, "Did it run?"): "yes" it ran to its end; "no" it did not run and this
 * command id never will on this PC; "maybe" anything else (it may have run, part way or before a restart, or may still run
 * once). A result never says "no" while a copy of the same command id could still run.
 */
export type Ran = "yes" | "no" | "maybe";
/** Errors that mean the program was never started (it is missing, not runnable, or the system could not start it). */
const NOT_STARTED = /^(?:ENOENT|EACCES|EPERM|ENOEXEC|ENOTDIR|EISDIR|E2BIG|EAGAIN|EMFILE|ENFILE|ENOMEM)$/;

/** Variable names a child never inherits: credentials, agent sockets, connection strings and Monomem's own paths. */
const CHILD_ENV_DENY =
  /(^MONOMEM_(TOKEN|TOKENS|RUNNER_SECRET|HOME)$)|^ONEMEMORY_HOME$|SECRET|TOKEN|PASSWORD|PASSWD|PWD$|API_?KEY|CREDENTIAL|PRIVATE_?KEY|_AUTH|DSN|CONNECTION_?STRING|SSH_AUTH_SOCK|GPG_AGENT/i;
/** A value carrying a password in a URL (scheme://user:pass@host). */
const URL_WITH_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:[^\s/@]+@/i;

/** The environment an allowlisted command gets: `source` minus every name CHILD_ENV_DENY matches and every URL-with-password value. */
export function childEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (CHILD_ENV_DENY.test(k) || (typeof v === "string" && URL_WITH_PASSWORD.test(v))) continue;
    env[k] = v;
  }
  return env;
}

/**
 * Run an allowlisted command. shell:false is the whole point -- argv is passed
 * as an array, so no value can ever be interpreted as shell syntax. The child
 * gets a trimmed environment (childEnv): credential-shaped variables, including
 * the runner secret and the store token, are removed. This is not a sandbox:
 * the child runs as the same user and can read any file that user can, the
 * data folder and its .token file included (docs/RUNNER.md, Honest limits).
 */
export function runCommand(
  file: string,
  args: string[],
  opts: { cwd?: string; timeoutMs: number }
): Promise<ExecOutcome> {
  const started = Date.now();
  // Scrub credential-shaped variables from the child's environment. An
  // allowlisted script has no business reading the secret that authorized it
  // -- and while we are at it, nor should it inherit unrelated API keys that
  // happen to be set on this machine. Narrow beats convenient here.
  const env = childEnv(process.env);
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        timeout: opts.timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        shell: false,
        windowsHide: true,
        env,
      },
      (err, stdout, stderr) => {
        const e = err as (Error & { code?: number | string; signal?: string }) | null;
        // Use the `killed` flag Node sets when IT enforced the timeout, rather
        // than inferring from elapsed time (which races on a slow machine).
        const killed = !!(e as (Error & { killed?: boolean }) | null)?.killed;
        const timedOut = killed;
        // Ended by itself (exit code 0 or another number): it ran. Never started (a spawn error): it did not. Anything
        // else (killed at the time limit, by a signal, or for too much output): it may have done part of its work.
        const ran: Ran = !e || (typeof e.code === "number" && !killed && !e.signal) ? "yes" : typeof e.code === "string" && NOT_STARTED.test(e.code) ? "no" : "maybe";
        resolve({
          exit_code: typeof e?.code === "number" ? e.code : e ? 1 : 0,
          signal: e?.signal ?? null,
          stdout: truncate(String(stdout ?? "")),
          stderr: truncate(String(stderr ?? "") + (e && !stderr ? `\n${e.message}` : "")),
          duration_ms: Date.now() - started,
          timed_out: timedOut,
          ran,
        });
      }
    );
  });
}

// ---- The loop ---------------------------------------------------------------

export interface RunnerDeps {
  store: Store;
  secret: string;
  allow: Allowlist;
  ledger: Ledger;
  now?: () => number;
  /** Timestamps of recent executions, for the flood ceiling. Managed here. */
  recent?: number[];
  /** Override this machine's name (tests, or multiple runners on one box). */
  runnerId?: string;
  /** Override RUNNER.taskNamespace (tests). "" / undefined = from RUNNER. */
  taskNamespace?: string;
}

/**
 * Tag a note `claimed`. A HINT only -- for people browsing the namespace and
 * for retention pruning. Whether a note has been handled is decided by the
 * local Ledger, because anyone with a store write token can set this tag.
 * Returns true if this call added the tag.
 */
export function claimNote(store: Store, note: NoteRecord): boolean {
  if (note.tags.includes(CLAIMED_TAG)) return false;
  try {
    const updated = store.update(
      note.id,
      { tags: [...note.tags, CLAIMED_TAG] },
      { ifRev: note.rev }
    );
    return updated !== null;
  } catch (e) {
    // ValidationError here means another writer moved the note first. Not a
    // fault, and not a reason to skip the command.
    if (e instanceof ValidationError) return false;
    throw e;
  }
}

function resultEnvelope(cmdId: string, payload: Record<string, unknown>): Record<string, unknown> {
  // `ran` is on every result; a path that does not say defaults to "maybe", the safe side (never a "no" that is not true).
  return { cmd_id: cmdId, completed_at: new Date().toISOString(), runner: runnerId(), ran: "maybe", ...payload };
}

/** Write the outcome (or refusal) back, signed, where the phone can read it. */
export function writeResult(
  store: Store,
  secret: string,
  cmdId: string,
  payload: Record<string, unknown>
): number | null {
  try {
    const note = store.create({
      namespace: RUNNER.resultsNamespace,
      title: `result ${cmdId}`,
      body: signedBody(secret, "result", resultEnvelope(cmdId, payload)),
      tags: [RESULT_TAG, `cmd:${cmdId}`],
      source: "monomem-runner",
    });
    return note.id;
  } catch (e) {
    // A result that can't be stored (e.g. output tripped the secret scanner)
    // must still leave a trace, or the operator sees silence and assumes the
    // PC is down.
    const why = e instanceof Error ? e.message : String(e);
    try {
      const note = store.create({
        namespace: RUNNER.resultsNamespace,
        title: `result ${cmdId}`,
        body: signedBody(secret, "result", {
          cmd_id: cmdId,
          runner: runnerId(),
          status: "error",
          error: `result could not be stored: ${why}`,
          // What the lost result said about the run (it may have run fine: only its note could not be stored).
          ran: payload.ran === "yes" || payload.ran === "no" ? payload.ran : "maybe",
          ...(typeof payload.resend_after === "string" ? { resend_after: payload.resend_after } : {}),
        }),
        tags: [RESULT_TAG, `cmd:${cmdId}`],
        source: "monomem-runner",
      });
      return note.id;
    } catch {
      console.error(`[monomem:runner] could not write result for ${cmdId}: ${why}`);
      return null;
    }
  }
}

/**
 * Update an already-open result note, falling back to a fresh note if the
 * update fails. Used to close out a "running" note once the command finishes.
 */
export function closeResult(
  store: Store,
  secret: string,
  noteId: number | null,
  cmdId: string,
  payload: Record<string, unknown>
): void {
  if (noteId !== null) {
    try {
      const body = signedBody(secret, "result", resultEnvelope(cmdId, payload));
      if (store.update(noteId, { body }) !== null) return;
    } catch {
      /* fall through to writing a new note */
    }
  }
  writeResult(store, secret, cmdId, payload);
}

/**
 * Answer the reserved introspection action: what may this PC be asked to do?
 * Worth having because the allowlist lives on the machine you are away from,
 * and guessing an action name just produces refusals.
 */
export function describeActions(allow: Allowlist): Record<string, unknown> {
  const actions = Object.entries(allow)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, e]) => ({
      action: name,
      description: e.description ?? "",
      params: Object.keys(e.params ?? {}),
    }));
  return { status: "ok", action: INTROSPECT_ACTION, actions, count: actions.length };
}

/**
 * Delete handled commands and results past the retention window. Without
 * this the namespaces grow forever, every poll pages through more history,
 * and a year from now the loop is reading thousands of dead notes.
 */
export function pruneOld(store: Store, days: number = RUNNER.retentionDays, now = Date.now()): number {
  if (!days || days <= 0) return 0;
  const cutoff = now - days * 86_400_000;
  const pageSize = 200;
  const maxPages = 100;
  const doomed: number[] = [];

  // list() returns NEWEST first, so the notes old enough to prune are at the
  // END of the namespace. An earlier version read only the first page and
  // stopped -- which meant retention quietly never deleted anything. Walk all
  // the way to the end, collect, then delete.
  for (const ns of [RUNNER.namespace, RUNNER.resultsNamespace]) {
    for (let page = 0; page < maxPages; page++) {
      const { notes, total } = store.list({
        namespace: ns,
        limit: pageSize,
        offset: page * pageSize,
        // Cleanup, not execution: a distrusted writer's old notes are pruned like any other.
        includeDistrusted: true,
      });
      if (notes.length === 0) break;
      for (const n of notes) {
        const handled = ns === RUNNER.resultsNamespace || n.tags.includes(CLAIMED_TAG);
        if (handled && Date.parse(n.updated_at) < cutoff) doomed.push(n.id);
      }
      if ((page + 1) * pageSize >= total) break;
    }
  }

  let removed = 0;
  for (const id of doomed) if (store.delete(id)) removed++;
  // Heartbeat notes of runner ids that stopped beating long ago (renamed hosts, containers).
  removed += pruneStaleHeartbeats(store, undefined, now);
  if (removed) audit({ op: "runner.prune", bytes: removed });
  return removed;
}

/** A command dated further ahead than this is not recorded when it is rejected (its id would be kept that long). */
const FUTURE_KEEP_MS = 86_400_000;

/**
 * `ran` (and `resend_after`) for an authenticated command a later gate rejected. Stale or with no valid time: it never runs,
 * "no". Dated ahead: its id is recorded as refused (when at most a day ahead), so a copy is refused while this record
 * lasts. Still "maybe": if the record is lost, the lost-record rule covers only commands sent before the restart plus a
 * minute, and this one is dated later, so a copy could run once its time comes. resend_after: when it can no longer run,
 * so a new command sent after it cannot make two runs.
 */
function lateRan(ledger: Ledger, v: Extract<VerifyResult, { ok: false }>, now: number): { ran: Ran; resend_after?: string } {
  if (v.late !== "future") return { ran: "no" };
  const issued = Date.parse(v.cmd?.issued_at ?? "");
  if (v.cmd_id && issued - now <= FUTURE_KEEP_MS) ledger.add(v.cmd_id, issued, now, true);
  return { ran: "maybe", resend_after: iso(issued + validitySpanMs()) };
}

/** Process one note end-to-end. Exported so tests can drive it directly. */
export async function processNote(deps: RunnerDeps, note: NoteRecord): Promise<string> {
  const now = deps.now ?? Date.now;
  const verdict = verifyCommand(deps.secret, note.body, now(), RUNNER.freshnessMs);
  const me = deps.runnerId ?? runnerId();

  if (!verdict.ok) {
    // An authenticated-but-late command addressed to another machine is that
    // machine's business: no reply from us, just stop looking at it.
    if (verdict.cmd?.target && verdict.cmd.target !== me) {
      deps.ledger.markNote(note.id);
      return `skipped: addressed to ${verdict.cmd.target}`;
    }
    deps.ledger.markNote(note.id);
    claimNote(deps.store, note);
    audit({ op: "runner.reject", id: note.id, namespace: note.namespace });
    // Only answer notes whose signature checked out. Anything else gets
    // silence -- replying would turn the runner into an oracle, and would let
    // a token holder plant "rejected" replies against real command ids.
    if (verdict.authenticated && verdict.cmd_id) {
      writeResult(deps.store, deps.secret, verdict.cmd_id, {
        status: "rejected",
        reason: verdict.reason,
        ...lateRan(deps.ledger, verdict, now()),
      });
    }
    return `rejected: ${verdict.reason}`;
  }

  const cmd = verdict.cmd;

  // Addressed to a different machine: leave it alone entirely -- not even
  // marked as seen, so it is re-checked (cheaply) until it goes stale.
  if (cmd.target && cmd.target !== me) {
    return `skipped: addressed to ${cmd.target}`;
  }

  // Claim in the LOCAL ledger. This is the only claim that counts.
  deps.ledger.markNote(note.id);
  if (deps.ledger.has(cmd.cmd_id)) {
    deps.ledger.flush();
    claimNote(deps.store, note);
    const refusedBefore = deps.ledger.wasRefused(cmd.cmd_id);
    audit({ op: "runner.replay", id: note.id, ...(refusedBefore ? { detail: "refused before" } : {}) });
    writeResult(deps.store, deps.secret, cmd.cmd_id, {
      status: "rejected",
      reason: refusedBefore
        ? "this command id was refused before, so it does not run: its first result says why, and when a new command may be sent."
        : "this command id has already been executed",
      ran: "maybe", // this copy did not run; whether the command did is in its first result
    });
    return "rejected: replay";
  }
  // The ledger cannot vouch for it: its record was lost at start (a command sent before then may already have run), or it
  // is full of ids that can still verify (it would have to forget one). Refused in writing, never run. A command the
  // lost-record rule refuses is recorded as refused, so a copy of it is refused too.
  const issuedMs = Date.parse(cmd.issued_at);
  const refusal = deps.ledger.refusal(issuedMs, now());
  if (refusal) {
    // Recorded as refused, so a copy of it is refused too. "no" for a full record, once that record is saved; "maybe" after
    // a lost one: the command may have run just before the restart (which is why it is refused).
    const kept = deps.ledger.add(cmd.cmd_id, issuedMs, now(), true);
    // A full record has room again once enough ids are past their time: counted now, with this refused id in its slot too.
    const resendAfter = refusal.code === "ledger-full" ? deps.ledger.roomAt() : refusal.resendAfter;
    claimNote(deps.store, note);
    audit({ op: "runner.refuse", id: note.id, detail: refusal.code });
    writeResult(deps.store, deps.secret, cmd.cmd_id, {
      status: "refused",
      reason: refusal.reason,
      ran: refusal.code === "ledger-full" && kept ? "no" : "maybe",
      ...(resendAfter !== undefined ? { resend_after: iso(resendAfter) } : {}),
    });
    return `refused: ${refusal.reason}`;
  }
  // Record BEFORE running (add() saves at once): if the machine dies mid-command we would rather not run it a second time on
  // restart. Kept until the command can no longer verify. A record that cannot be saved refuses the command (fail closed).
  if (!deps.ledger.add(cmd.cmd_id, issuedMs, now())) {
    // The id is kept as refused (add), but only in memory until a save works: a restart before then could still run this
    // command once while it verifies, so a new one sent before that time could make two runs.
    const why =
      `this PC could not save its record of the commands it has run (${deps.ledger.lastWriteError || "error"}), so it did not run this command. ` +
      "Check the runner's data folder (a full disk, or a program holding data/runner-seen.json open). Send it again after " +
      `${iso(issuedMs + validitySpanMs())}, when this one can no longer run: before then, a restart of the runner could still run it, and then both would run.`;
    claimNote(deps.store, note);
    audit({ op: "runner.refuse", id: note.id, detail: "ledger-write" });
    // "maybe", not "no": until a save works, a restart could still run this one once (see above).
    writeResult(deps.store, deps.secret, cmd.cmd_id, { status: "refused", reason: why, ran: "maybe", resend_after: iso(issuedMs + validitySpanMs()) });
    return `refused: ${why}`;
  }
  claimNote(deps.store, note);

  const done = await executeCommand(deps, cmd, note.id, note.namespace);
  return done.verdict;
}

export interface ExecDone {
  /** processNote-style verdict string ("ok", "failed", "refused: ...", "ok: actions listed"). */
  verdict: string;
  ok: boolean;
  status: string;
  exit_code?: number | null;
  output?: string;
  reason?: string;
}

/**
 * Steps shared by signed command notes and approved command tasks, run AFTER
 * the command passed verification and was recorded in the replay ledger:
 * the reserved introspection action, the allowlist gate, then the spawn
 * (shell:false) and the signed result note. Nothing here widens what an
 * allowlist entry permits.
 */
export async function executeCommand(
  deps: RunnerDeps,
  cmd: CommandEnvelope,
  auditId: number,
  auditNamespace: string
): Promise<ExecDone> {
  // The reserved introspection action never executes anything -- it just
  // reports what this machine is willing to do.
  if (cmd.action === INTROSPECT_ACTION) {
    const desc = describeActions(deps.allow);
    writeResult(deps.store, deps.secret, cmd.cmd_id, { ...desc, ran: "yes" }); // the request (list the actions) was carried out
    return { verdict: "ok: actions listed", ok: true, status: "ok", output: JSON.stringify(desc) };
  }

  const resolved = resolveAction(deps.allow, cmd.action, cmd.params ?? {});
  if (!resolved.ok) {
    audit({ op: "runner.refuse", id: auditId });
    // Its id was recorded before this check, so a copy is refused as a replay: "no" stays true.
    writeResult(deps.store, deps.secret, cmd.cmd_id, { status: "refused", reason: resolved.reason, ran: "no" });
    return { verdict: `refused: ${resolved.reason}`, ok: false, status: "refused", reason: resolved.reason };
  }

  // Open the result note BEFORE spawning anything. If the PC loses power or
  // the process is killed mid-command, the operator still finds a note saying
  // "running since 14:02" instead of silence -- which, from another country,
  // is the difference between "it's working on it" and "my PC is dead".
  audit({ op: "runner.exec", id: auditId, namespace: auditNamespace });
  const openId = writeResult(deps.store, deps.secret, cmd.cmd_id, {
    status: "running",
    action: cmd.action,
    started_at: new Date().toISOString(),
    pid: process.pid,
    ran: "maybe", // started, not finished: if this stays the last word (the PC died), it may have run part way
  });

  const outcome = await runCommand(resolved.file, resolved.args, {
    cwd: resolved.cwd,
    timeoutMs: resolved.timeoutMs,
  });
  const status = outcome.timed_out ? "timed_out" : outcome.exit_code === 0 ? "ok" : "failed";
  closeResult(deps.store, deps.secret, openId, cmd.cmd_id, {
    status,
    action: cmd.action,
    ...outcome,
  });
  return {
    verdict: outcome.exit_code === 0 ? "ok" : "failed",
    ok: outcome.exit_code === 0 && !outcome.timed_out,
    status,
    exit_code: outcome.exit_code,
    output: [outcome.stdout, outcome.stderr].filter(Boolean).join("\n"),
  };
}

/**
 * Would this note be EXECUTED (as opposed to rejected, refused as a replay,
 * or skipped)? Only these count against the flood budget, so junk posted by
 * a token holder without the secret can never crowd out real commands.
 */
function isRunnable(deps: RunnerDeps, note: NoteRecord, now: number): boolean {
  const v = verifyCommand(deps.secret, note.body, now, RUNNER.freshnessMs);
  if (!v.ok) return false;
  if (v.cmd.target && v.cmd.target !== (deps.runnerId ?? runnerId())) return false;
  // One the ledger would refuse (lost record, full ledger) is answered on the rejects path: it never spends the flood budget.
  return !deps.ledger.has(v.cmd.cmd_id) && deps.ledger.refusal(Date.parse(v.cmd.issued_at), now) === null;
}

/**
 * One poll pass. Returns how many notes were dealt with (run, refused or
 * rejected). Notes are examined newest-first, so a fresh real command is
 * found even behind a pile of junk; the runnable ones then execute
 * oldest-first, in the order they were sent.
 */
export async function pollOnce(deps: RunnerDeps): Promise<number> {
  deps.ledger.startPoll();
  // Page through the namespace rather than reading one window: handled notes
  // stay until pruned, so a single window could hide pending ones forever.
  const pageSize = 100;
  const maxPages = 20; // bounded so one poll can't run forever
  const pending: NoteRecord[] = []; // newest first, as list() returns them
  for (let page = 0; page < maxPages; page++) {
    const { notes, total } = deps.store.list({
      namespace: RUNNER.namespace,
      limit: pageSize,
      offset: page * pageSize,
    });
    if (notes.length === 0) break;
    // The local ledger -- not the `claimed` tag -- decides what is pending.
    for (const n of notes) if (!deps.ledger.hasNote(n.id)) pending.push(n);
    if ((page + 1) * pageSize >= total) break;
  }

  const now = (deps.now ?? Date.now)();
  const runnable: NoteRecord[] = [];
  let handled = 0;
  let rejects = 0;
  for (const note of pending) {
    if (isRunnable(deps, note, now)) {
      runnable.push(note);
      continue;
    }
    // Bounded: junk costs a ledger entry and a tag write each. What is left
    // over is examined next pass; it never touches the execution budget.
    if (rejects >= RUNNER.maxRejectsPerPoll) continue;
    rejects++;
    try {
      const verdict = await processNote(deps, note);
      if (!verdict.startsWith("skipped")) handled++;
      else rejects--; // another machine's command is not junk
    } catch (e) {
      console.error(`[monomem:runner] note ${note.id} failed:`, e);
    }
  }
  runnable.reverse(); // oldest first

  // Flood control, on VERIFIED commands only. If the signing secret ever
  // leaked, an attacker could queue thousands of valid commands. Overflow is
  // DEFERRED, not refused: a genuine burst still runs across several polls.
  deps.recent = (deps.recent ?? []).filter((t) => now - t < RUNNER.windowMs);
  const windowRoom = Math.max(0, RUNNER.maxPerWindow - deps.recent.length);
  const room = Math.min(RUNNER.maxPerPoll, windowRoom);
  if (runnable.length > room) {
    console.error(
      `[monomem:runner] ${runnable.length} commands pending, running ${room} this pass`
    );
  }

  for (const note of runnable.slice(0, room)) {
    deps.recent.push(now);
    try {
      await processNote(deps, note);
      handled++;
    } catch (e) {
      // One bad note must never kill the loop -- that would silently end
      // remote control until the operator next looks at the PC.
      console.error(`[monomem:runner] note ${note.id} failed:`, e);
    }
  }
  deps.ledger.flush();
  return handled;
}

/**
 * Heartbeat: one note PER RUNNER ("runner heartbeat: <runner id>"), updated in
 * place, saying this loop is alive. This is what lets the operator tell "PC
 * ignored me" from "PC isn't listening" -- and, with several PCs, which one.
 * (Before 1.4.0 every runner shared one note titled "runner heartbeat", so one
 * live PC hid another dead one; that title is no longer written.)
 */
let heartbeatId: number | null = null;

export function beat(store: Store, secret: string, startedAt: string): void {
  const title = heartbeatTitle(runnerId());
  // Signed, so a token holder cannot keep a dead PC looking alive. They can
  // still replay an OLD signed beat, which only ever makes it look staler.
  const body = signedBody(secret, "heartbeat", {
    alive_at: new Date().toISOString(),
    started_at: startedAt,
    pid: process.pid,
    host: process.env.COMPUTERNAME || process.env.HOSTNAME || "unknown",
    runner: runnerId(),
    poll_ms: RUNNER.pollMs,
    // What runner_status needs to count only commands THIS runner would run,
    // and to size its "offline" threshold from the real beat interval.
    heartbeat_ms: RUNNER.heartbeatMs,
    task_namespace: RUNNER.taskNamespace,
  });
  try {
    // Cache the id. Re-scanning a window each beat would silently start
    // creating duplicate heartbeats once the namespace outgrew that window,
    // and duplicate heartbeats are worse than none -- you would not know
    // which one to trust.
    if (heartbeatId !== null && store.update(heartbeatId, { body }) !== null) return;
    const existing = store
      .list({ namespace: "runner", limit: 200, withTags: ["heartbeat"], includeDistrusted: true })
      .notes.find((n) => n.title === title);
    if (existing) {
      heartbeatId = existing.id;
      store.update(existing.id, { body });
    } else {
      heartbeatId = store.create({
        namespace: "runner",
        title,
        body,
        tags: ["heartbeat"],
        source: "monomem-runner",
      }).id;
    }
  } catch {
    /* a missed heartbeat must not stop command processing */
  }
}

/** Test seam: forget the cached heartbeat note. */
export function resetHeartbeat(): void {
  heartbeatId = null;
}

export interface StartedRunner {
  stop: () => void;
}

/** Start the polling loop. Returns a handle so callers/tests can stop it. */
export function startRunner(deps: RunnerDeps): StartedRunner {
  const startedAt = new Date().toISOString();
  let stopped = false;
  let busy = false;

  const tick = async (): Promise<void> => {
    if (stopped || busy) return; // never overlap passes
    busy = true;
    try {
      await pollOnce(deps);
      await pollTasks(deps);
    } finally {
      busy = false;
    }
  };

  beat(deps.store, deps.secret, startedAt);
  const pollTimer = setInterval(() => void tick(), RUNNER.pollMs);
  // Prune on its own clock, not on every heartbeat. Heartbeats are every few
  // minutes; walking both namespaces to the end that often is wasted work on
  // a store with any history in it.
  let lastPrune = 0;
  const beatTimer = setInterval(() => {
    beat(deps.store, deps.secret, startedAt);
    const now = (deps.now ?? Date.now)();
    if (now - lastPrune < RUNNER.pruneEveryMs) return;
    lastPrune = now;
    try {
      pruneOld(deps.store);
    } catch (e) {
      console.error("[monomem:runner] prune failed:", e);
    }
  }, RUNNER.heartbeatMs);
  void tick();

  return {
    stop(): void {
      stopped = true;
      clearInterval(pollTimer);
      clearInterval(beatTimer);
    },
  };
}

/** Entry point for `npm run runner`. */
export function main(): void {
  const secret = process.env.MONOMEM_RUNNER_SECRET?.trim();
  if (!secret) {
    console.error(
      "[monomem:runner] refusing to start: MONOMEM_RUNNER_SECRET is not set.\n" +
        "Without it every note in the commands namespace would be unauthenticated input."
    );
    process.exit(1);
  }
  if (RUNNER_SETTING_ERRORS.length) {
    for (const e of RUNNER_SETTING_ERRORS) console.error(`[monomem:runner] refusing to start: ${e}.`);
    process.exit(1);
  }
  const allow = loadAllowlist();
  if (Object.keys(allow).length === 0) {
    console.error(
      "[monomem:runner] warning: no allowlisted actions. The runner will refuse everything " +
        "until data/runner-allow.json (or MONOMEM_RUNNER_ALLOW) names some."
    );
  }
  const lockPath = join(PROJECT_ROOT, "data", "runner.lock");
  if (!acquireLock(lockPath)) {
    console.error("[monomem:runner] another runner is already holding the lock; exiting.");
    process.exit(1);
  }
  const dbPath = process.env.MONOMEM_DB_PATH || join(PROJECT_ROOT, "data", "state.db");
  const store = new Store(dbPath);
  const ledger = new Ledger(join(PROJECT_ROOT, "data", "runner-seen.json"));
  const guard = ledger.guard();
  if (guard) {
    console.error(
      `[monomem:runner] this PC's record of the commands it has run (data/runner-seen.json) is new: it was missing or unreadable ` +
        `(as at a first start), or "npm run runner -- init" made it a moment ago. So this PC cannot tell which recent commands already ran. ` +
        `Until ${new Date(guard.until).toISOString()}, a command sent before ${new Date(guard.from + FUTURE_SKEW_MS).toISOString()} ` +
        `is refused in writing; send it again after that.`
    );
  }
  const handle = startRunner({ store, secret, allow, ledger });

  const shutdown = (): void => {
    handle.stop();
    releaseLock(lockPath);
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  console.error(
    `[monomem:runner] listening on namespace "${RUNNER.namespace}" every ${RUNNER.pollMs}ms ` +
      `(${Object.keys(allow).length} allowed action(s))`
  );
  console.error(
    RUNNER.taskNamespace
      ? `[monomem:runner] command tasks ON: namespace "${RUNNER.taskNamespace}", this runner is "${runnerId()}" ` +
          "(only admin-approved tasks addressed to that name run)"
      : "[monomem:runner] command tasks off (set MONOMEM_RUNNER_TASK_NAMESPACE to enable)"
  );
}

/** Helper for senders (phone/CLI): build a ready-to-post signed command. */
export function buildCommand(
  secret: string,
  action: string,
  params: Record<string, string> = {},
  target = ""
): CommandEnvelope {
  const base = {
    cmd_id: randomUUID(),
    action,
    params,
    target,
    issued_at: new Date().toISOString(),
    nonce: randomUUID(),
  };
  if (hasControlChars(base)) throw new Error("control characters are not allowed in a command");
  return { v: COMMAND_FORMAT, ...base, sig: signCommand(secret, base) };
}
