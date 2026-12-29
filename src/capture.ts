// Automatic memory, part 1: turning a hook payload into one stored capture event.
//
// The agent's hooks (`monomem hook <event>`, see hook.ts) hand us Claude Code's JSON. Here it is normalized to one
// small CaptureEvent, checked against the capture settings (kill switch, excluded folders, skipped tools), REDACTED
// (<private> blocks and secrets, see redact.ts) and truncated, and only then written: to the capture_events table, or,
// when the database cannot be used right now, to a JSONL spool in the data directory that a later hook drains. The
// spool only ever holds redacted events.
//
// Nothing here throws to the hook: errors are the caller's to swallow (hook.ts never fails the agent).
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { Store } from "./store.js";
import { redact } from "./redact.js";
import { captureAad, encrypt, keyFileProblem, spoolAad } from "./crypto.js";
import { currentWriter } from "./actor.js";
import { isOutsideTool } from "./taint.js";
import { isShellFetch } from "./shell-fetch.js";
import { audit } from "./security.js";
import { beginImmediate } from "./store/write-lock.js";

export const HOOK_EVENTS = ["session-start", "user-prompt", "post-tool", "post-tool-failure", "stop", "subagent-stop", "session-end", "pre-compact"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/** Longest stored field (input / output), after redaction. */
export const FIELD_MAX = 4096;
/** What is redacted at most per field: a 1 MiB tool output is cut to this BEFORE the (linear, but not free) secret scan. */
const REDACT_WINDOW = 64 * 1024;
/** The spool stops growing past this (events are then dropped; capture is best effort, the agent never waits). */
export const SPOOL_MAX_BYTES = 10 * 1024 * 1024;
export const SPOOL_FILE = "capture-spool.jsonl";

export interface CaptureEvent {
  session_id: string;
  cwd: string;
  event: HookEvent;
  tool: string;
  input: string;
  output: string;
  ok: boolean;
  /** Size of the raw input + output before truncation. */
  bytes: number;
  at: string;
  /** session-start only: the model the app reported (Claude Code sends it sometimes). Unverified. */
  model?: string;
  /** A shell tool call whose command looks like a network fetch (shell-fetch.ts). A weak hint for the digest only; never a trust mark. */
  shell_fetch?: boolean;
}

export interface CaptureSettings {
  enabled: boolean;
  exclude: string[];
  skipTools: string[];
}

const list = (v: unknown): string[] =>
  (Array.isArray(v) ? v.map(String) : typeof v === "string" ? v.split(",") : []).map((s) => s.trim()).filter(Boolean);

/** Settings: MONOMEM_CAPTURE / _EXCLUDE / _SKIP_TOOLS, else <data dir>/capture.json ({capture, exclude, skip_tools}). Env wins. */
export function captureSettings(dataDir: string, env: NodeJS.ProcessEnv = process.env): CaptureSettings {
  let file: Record<string, unknown> = {};
  try {
    const p = join(dataDir, "capture.json");
    if (existsSync(p)) {
      const v = JSON.parse(readFileSync(p, "utf8")) as unknown;
      if (v && typeof v === "object" && !Array.isArray(v)) file = v as Record<string, unknown>;
    }
  } catch {
    /* unreadable settings file: defaults (env still applies) */
  }
  const sw = (env.MONOMEM_CAPTURE ?? (typeof file.capture === "string" ? file.capture : "")).trim().toLowerCase();
  return {
    enabled: !["off", "0", "false", "no"].includes(sw),
    exclude: env.MONOMEM_CAPTURE_EXCLUDE !== undefined ? list(env.MONOMEM_CAPTURE_EXCLUDE) : list(file.exclude),
    skipTools: env.MONOMEM_CAPTURE_SKIP_TOOLS !== undefined ? list(env.MONOMEM_CAPTURE_SKIP_TOOLS) : list(file.skip_tools),
  };
}

const slash = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");

/** `*` = one path segment, `**` = any depth. Case-insensitive on Windows. Matches the whole path. */
export function globMatch(glob: string, path: string, platform: NodeJS.Platform = process.platform): boolean {
  const g = slash(glob);
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, platform === "win32" ? "i" : "").test(slash(path));
}

/** Monomem's own tools are never recorded (reading memory is not work worth remembering, and it would loop). */
export function isOwnTool(tool: string): boolean {
  return /^mcp__monomem__/.test(tool);
}

export function shouldCapture(ev: CaptureEvent, s: CaptureSettings): boolean {
  if (!s.enabled || !ev.session_id) return false;
  if (ev.tool && (isOwnTool(ev.tool) || s.skipTools.includes(ev.tool))) return false;
  if (ev.cwd && s.exclude.some((g) => globMatch(g, ev.cwd))) return false;
  return true;
}

const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v));

/** A tool result as text: a shell result's stdout + stderr, otherwise the JSON. */
function resultText(v: unknown): string {
  const o = v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  if (o && (typeof o.stdout === "string" || typeof o.stderr === "string")) return [o.stdout, o.stderr].filter((x) => typeof x === "string" && x).join("\n");
  return str(v);
}

/** Redact first (on a bounded window), then cut to FIELD_MAX. */
export function cleanField(raw: string): string {
  const r = redact(raw.length > REDACT_WINDOW ? raw.slice(0, REDACT_WINDOW) : raw).text;
  return r.length > FIELD_MAX ? r.slice(0, FIELD_MAX - 1) + "…" : r;
}

/** Claude Code's hook JSON -> one CaptureEvent (already redacted and truncated). */
export function normalizeHookInput(event: HookEvent, raw: unknown, now: Date = new Date()): CaptureEvent {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const sid = typeof r.session_id === "string" ? r.session_id.slice(0, 200) : "";
  const cwd = typeof r.cwd === "string" ? r.cwd.slice(0, 1000) : process.cwd();
  let tool = "";
  let input = "";
  let output = "";
  let ok = true;
  if (event === "post-tool" || event === "post-tool-failure") {
    tool = typeof r.tool_name === "string" ? r.tool_name.slice(0, 200) : "";
    input = str(r.tool_input);
    if (event === "post-tool-failure") {
      ok = false;
      output = str(r.error) || resultText(r.tool_response);
    } else output = resultText(r.tool_response);
  } else if (event === "user-prompt") input = str(r.prompt);
  else if (event === "session-start") input = str(r.source);
  else input = str(r.last_assistant_message ?? r.prompt_response ?? r.reason); // prompt_response: Gemini CLI AfterAgent
  const bytes = input.length + output.length;
  // One printable line, at most 100 chars: it is shown in the dashboard and must not forge extra lines.
  const model = event === "session-start" && typeof r.model === "string" ? r.model.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2028\u2029\u2066-\u2069]/g, "").trim().slice(0, 100) : "";
  // Classified on the RAW command (before it is cut to FIELD_MAX); only the yes/no is kept.
  const toolInput = r.tool_input && typeof r.tool_input === "object" ? (r.tool_input as Record<string, unknown>) : null;
  const fetched = (event === "post-tool" || event === "post-tool-failure") && typeof toolInput?.command === "string" && isShellFetch(tool, toolInput.command);
  return { session_id: sid, cwd, event, tool, input: cleanField(input), output: cleanField(output), ok, bytes, at: now.toISOString(), ...(model ? { model } : {}), ...(fetched ? { shell_fetch: true } : {}) };
}

/** A tool result from outside content (the web, another MCP server): what marks a session as having read outside content. */
const isOutsideEvent = (ev: CaptureEvent): boolean => (ev.event === "post-tool" || ev.event === "post-tool-failure") && Boolean(ev.output) && isOutsideTool(ev.tool);

/**
 * Store one event (caller holds no transaction). Creates the session row on first sight. Returns whether the session is
 * new, so the caller can run its once-per-session housekeeping (drain the spool, distill crashed sessions).
 */
export function recordEvent(store: Store, ev: CaptureEvent & { spool_id?: string }, namespace: string): { newSession: boolean; seq: number } {
  const db = store.captureDb();
  beginImmediate(db);
  try {
    // 1.5.0 (R1-13): a spooled line carries an id; one already stored (the drain was cut off after the insert) is not stored again.
    if (ev.spool_id && db.prepare("SELECT 1 FROM capture_events WHERE spool_id = ?").get(ev.spool_id)) {
      db.exec("ROLLBACK");
      return { newSession: false, seq: 0 };
    }
    const created = Number(
      db
        .prepare("INSERT OR IGNORE INTO sessions (id, namespace, cwd, started_at, writer) VALUES (?, ?, ?, ?, ?)")
        .run(ev.session_id, namespace, ev.cwd, ev.at, currentWriter() || null).changes ?? 0
    );
    const res = db
      .prepare("INSERT INTO capture_events (session_id, at, event, tool, input, input_enc, output, output_enc, ok, bytes, spool_id, shell_fetch) VALUES (?, ?, ?, ?, '', NULL, '', NULL, ?, ?, ?, ?)")
      .run(ev.session_id, ev.at, ev.event, ev.tool, ev.ok ? 1 : 0, ev.bytes, ev.spool_id ?? null, ev.shell_fetch === true ? 1 : 0);
    const seq = Number(res.lastInsertRowid);
    if (ev.input) {
      const sealed = store.sealCapture(ev.input, captureAad(seq, ev.session_id, "input"));
      db.prepare("UPDATE capture_events SET input = ?, input_enc = ? WHERE seq = ?").run(sealed.text, sealed.enc, seq);
    }
    if (ev.output) {
      const sealed = store.sealCapture(ev.output, captureAad(seq, ev.session_id));
      db.prepare("UPDATE capture_events SET output = ?, output_enc = ? WHERE seq = ?").run(sealed.text, sealed.enc, seq);
    }
    db.prepare(
      `UPDATE sessions SET event_count = event_count + 1${ev.event === "user-prompt" ? ", prompt_count = prompt_count + 1" : ""}${
        ev.event === "session-end" ? ", ended_at = ?" : ""
      } WHERE id = ?`
    ).run(...(ev.event === "session-end" ? [ev.at] : []), ev.session_id);
    // Only when reported: a later session-start without it (after /clear) keeps the stored value.
    if (ev.model) db.prepare("UPDATE sessions SET model = ? WHERE id = ?").run(ev.model, ev.session_id);
    // 1.4.0: this session read outside content; notes written in its namespace while it lasts are marked (Store.taintFor).
    if (isOutsideEvent(ev)) db.prepare("UPDATE sessions SET outside_at = MAX(COALESCE(outside_at, ''), ?) WHERE id = ?").run(ev.at, ev.session_id);
    db.exec("COMMIT");
    return { newSession: created === 1, seq };
  } catch (e) {
    try {
      db.exec("ROLLBACK");
    } catch {
      /* nothing to roll back */
    }
    throw e;
  }
}

/** AAD binding a sealed event output / input to its row (crypto.ts, where every AAD lives). */
export { captureAad } from "./crypto.js";

/** A stored event's input, opened like its output; "" when it was sealed with a key that is gone. */
export function eventInput(store: Store, r: { seq: number; input: string; input_enc: string | null }, sessionId: string): string {
  try {
    return store.openCapture(r.input, r.input_enc, captureAad(r.seq, sessionId, "input"));
  } catch {
    return "";
  }
}

// ---- spool ------------------------------------------------------------------------------------------------------------

export interface SpooledEvent extends CaptureEvent {
  namespace: string;
  /** Failed drains so far; past SPOOL_MAX_TRIES the event is dropped, so one bad line cannot cycle through the spool forever. */
  tries?: number;
  /** 1.5.0: random id given when spooled; the store ignores a second insert of the same id (exactly-once drain). */
  spool_id?: string;
  /** 1.5.0: the event itself is already stored; only the late outside-read mark (retroTaint) is still owed. */
  retro_only?: boolean;
}

export const SPOOL_MAX_TRIES = 5;
/** A `.draining` file this old was left by a hook that died mid-drain: the next drain adopts it. */
const STALE_DRAIN_MS = 10 * 60_000;

/**
 * One spool line. With a key (1.5.0 S-02b) it is `{spool_id, tries, sealed}`: the whole event sealed and bound to its spool
 * id. Without one it is the event itself, as before. `seal` returns null when there is no key.
 */
function spoolLine(ev: SpooledEvent, seal: (plain: string, aad: string) => string | null): object {
  const full = { ...ev, spool_id: ev.spool_id ?? randomBytes(16).toString("hex") };
  const sealed = seal(JSON.stringify(full), spoolAad(full.spool_id));
  return sealed ? { spool_id: full.spool_id, ...(full.tries ? { tries: full.tries } : {}), sealed } : full;
}

/** Spool one event, sealed when `key` is given (the key beside the database; null = encryption off). */
export function spoolEvent(dataDir: string, ev: SpooledEvent, key: Buffer | null): boolean {
  try {
    return appendSpool(dataDir, spoolLine(ev, (plain, aad) => (key ? encrypt(plain, key, aad) : null)));
  } catch {
    return false;
  }
}

function appendSpool(dataDir: string, line: object): boolean {
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const p = join(dataDir, SPOOL_FILE);
    if (existsSync(p) && statSync(p).size > SPOOL_MAX_BYTES) return false;
    appendFileSync(p, JSON.stringify(line) + "\n", { mode: 0o600 });
    try {
      chmodSync(p, 0o600);
    } catch {
      /* Windows: no POSIX modes */
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Move the spool aside (a rename is atomic, so two hooks never drain the same lines) and store every event in it.
 * A line that cannot be stored is put back into the spool. Returns how many were stored.
 */
export function drainSpool(store: Store, dataDir: string, now = Date.now()): number {
  const p = join(dataDir, SPOOL_FILE);
  const files: string[] = [];
  const take = (from: string, n: number): void => {
    const to = `${p}.${process.pid}-${n}.draining`;
    try {
      renameSync(from, to);
      files.push(to);
    } catch {
      /* another hook is draining it */
    }
  };
  if (existsSync(p)) take(p, 0);
  // Adopt what a killed hook left behind, so it is stored (or dropped) instead of lying there forever.
  try {
    for (const f of readdirSync(dataDir)) {
      const full = join(dataDir, f);
      if (f.startsWith(SPOOL_FILE + ".") && f.endsWith(".draining") && !files.includes(full) && now - statSync(full).mtimeMs > STALE_DRAIN_MS) take(full, files.length + 1);
    }
  } catch {
    /* no data dir */
  }
  let stored = 0;
  // Why events were let go, each counted on its own, so the audit line says only what is true.
  const lost = { tries: 0, full: 0, unsealable: 0 };
  for (const taken of files) {
    try {
      for (const line of readFileSync(taken, "utf8").split("\n")) {
        if (!line.trim()) continue;
        let raw: Record<string, unknown> | null;
        try {
          raw = JSON.parse(line) as Record<string, unknown> | null;
        } catch {
          continue; // a torn line (a hook killed mid-write) is dropped
        }
        let ev: SpooledEvent;
        const sealedLine = raw && typeof raw.sealed === "string" ? raw : null;
        if (sealedLine) {
          // A sealed line opens only with the key and under the spool id it was sealed with; the id it carries is the one used.
          const id = String(sealedLine.spool_id ?? "");
          try {
            ev = { ...(JSON.parse(store.openCapture("", sealedLine.sealed as string, spoolAad(id))) as SpooledEvent), spool_id: id, tries: Number(sealedLine.tries) || 0, ...(sealedLine.retro_only ? { retro_only: true } : {}) };
          } catch {
            // Key gone, or the line was moved under another id: kept as it is until the try limit, never opened.
            const tries = (Number(sealedLine.tries) || 0) + 1;
            if (tries >= SPOOL_MAX_TRIES) lost.tries++;
            else if (!appendSpool(dataDir, { ...sealedLine, tries })) lost.full++;
            continue;
          }
        } else ev = raw as unknown as SpooledEvent;
        if (!ev || typeof ev.session_id !== "string" || !(HOOK_EVENTS as readonly string[]).includes(ev.event)) continue;
        const respool = (extra: Partial<SpooledEvent>): void => {
          const tries = (Number(ev.tries) || 0) + 1;
          if (tries >= SPOOL_MAX_TRIES) {
            lost.tries++;
            return;
          }
          // A sealed line goes back as it was, with its count of tries (kept outside the seal, as is retro_only): it needs
          // no new seal, so a key file that cannot be read right now loses nothing. A plain line comes back sealed when the
          // store seals; while the key file cannot be read it goes back as it was (it was plain in the spool already).
          let back: object;
          if (sealedLine) back = { ...sealedLine, tries, ...(extra.retro_only ? { retro_only: true } : {}) };
          else {
            try {
              back = spoolLine({ ...ev, ...extra, tries }, (plain, aad) => store.sealCapture(plain, aad).enc);
            } catch (e) {
              if (!keyFileProblem(e)) {
                lost.unsealable++; // the store refuses to write plaintext (its key went missing): never spooled in the clear
                return;
              }
              back = { ...ev, ...extra, tries };
            }
          }
          if (!appendSpool(dataDir, back)) lost.full++;
        };
        if (!ev.retro_only) {
          try {
            recordEvent(store, ev, typeof ev.namespace === "string" ? ev.namespace : "");
          } catch {
            respool({});
            continue;
          }
          stored++;
        }
        // Stored late: notes written since that outside read got no mark at the time, so they get it now. Its own try: a failure
        // here must not store the event twice. Three tries in place, then a retro-only line for the next drain.
        if (ev.retro_only || isOutsideEvent(ev)) {
          let marked = false;
          for (let i = 0; i < 3 && !marked; i++) {
            try {
              store.retroTaint(ev.cwd, ev.at, ev.tool);
              marked = true;
            } catch {
              /* retry */
            }
          }
          if (!marked) respool({ retro_only: true });
        }
      }
    } finally {
      try {
        unlinkSync(taken);
      } catch {
        /* best effort */
      }
    }
  }
  const why = [
    lost.tries ? `${lost.tries} event(s) dropped after ${SPOOL_MAX_TRIES} tries` : "",
    lost.full ? `${lost.full} event(s) dropped: the spool is full` : "",
    lost.unsealable ? `${lost.unsealable} event(s) dropped: they could not be kept sealed (the key file is missing)` : "",
  ].filter(Boolean);
  if (why.length) audit({ op: "spool-drop", kind: "capture", detail: why.join("; ") });
  return stored;
}

/** Spool bytes, including `.draining` files a drain is working on (or a killed one left). */
export function spoolSize(dataDir: string): number {
  try {
    return readdirSync(dataDir)
      .filter((f) => f === SPOOL_FILE || (f.startsWith(SPOOL_FILE + ".") && f.endsWith(".draining")))
      .reduce((n, f) => n + statSync(join(dataDir, f)).size, 0);
  } catch {
    return 0;
  }
}

/** Captured events no session summary has taken in yet (doctor): a growing number means session hooks are failing. */
export function captureBacklog(store: Store): number {
  const r = store.captureDb().prepare("SELECT COUNT(*) AS n FROM capture_events e JOIN sessions s ON s.id = e.session_id WHERE e.seq > s.distilled_seq").get() as { n: number };
  return Number(r.n);
}

/** Most recent capture time (doctor), or null. */
export function lastCaptureAt(store: Store): string | null {
  const r = store.captureDb().prepare("SELECT MAX(at) AS at FROM capture_events").get() as { at: string | null } | undefined;
  return r?.at ?? null;
}
