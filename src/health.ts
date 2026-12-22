// `monomem health`: one pass over the checks Monomem already has (doctor essentials, security settings, the poisoning
// drill, the audit chain, held writes, distrust rules, redaction markers, the meter) and one grade with a rule anyone can
// re-compute from the lines. The store is opened to count things (opening an older database file upgrades its schema once)
// and drill works on a copy. The only thing health writes is one small row noting how long the audit log was.
import { createHash } from "node:crypto";
import { accessSync, constants as fsc, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { BIND_HOST, DATA_DIR, DB_PATH } from "./config.js";
import { runDrill, DRILL_SCOPE, type DrillReport } from "./drill.js";
import { meterStats } from "./meter.js";
import { cardBrand, cardFooter, esc, svgLines } from "./receipts.js";
import { auditFailureCount, auditPath as defaultAuditPath, printable, verifyAuditChain } from "./security.js";
import { Store } from "./store.js";
import { describeDbFailure } from "./db-problem.js";
import { embeddingsConfig } from "./embeddings.js";
import { searchStatusText } from "./search-status.js";
import { acceptLegacyHeartbeats } from "./liveness.js";
import { scanPii } from "./pii.js";
import { qualityReport } from "./quality.js";
/** The hygiene line scans the newest notes only: the pair scans are quadratic (2,000 notes took 4 s). `monomem review duplicates` scans more. */
const HYGIENE_NEWEST = 400;
import { backupFailure, backupsDir, dailyBackupsOn } from "./backup-schedule.js";
import { backupAgeDays } from "./digest.js";
import { leftOutText, plainCopyDir, plainFileCount, plainFilesLeft } from "./plain-copy.js";
import { readPlainCopyStatus, readUiSettings } from "./ui/settings.js";
import { plainCopyOn } from "./prompt/switches.js";
import { encryptionEnabled } from "./crypto.js";
import { recallRate, renderRecallRate } from "./recall-rate.js";
import { syncProblem } from "./sync/device.js";
import { bridgeLine, heldImports } from "./claude-refresh.js";

/** Daily backups on, but none for this many days: check warns (the server was not running, or every copy failed). */
const BACKUP_LATE_DAYS = 2;

/** info: a fact worth showing that never lowers the grade. */
export type Status = "ok" | "warn" | "fail" | "info";
export interface HealthCheck {
  id: string;
  /** Short name, used on the card. */
  label: string;
  status: Status;
  /** One line: what was found and what it means. */
  text: string;
  /** Warn and fail lines only: a sentence the person can paste to their agent to get help with this line. */
  ask?: string;
}

/**
 * "Fix it with your agent": what to paste to an agent for each warning. Each one asks the agent to look and explain
 * first and to ask before it changes anything, so pasting it never changes a setting by itself.
 */
const ASK: Record<string, string> = {
  node: "Check which Node.js version I have and tell me how to install Node.js 22.16 or later. Ask me before you install anything.",
  database: "Run monomem check --setup and explain the Database problem in plain words. Do not delete, move or replace the database file; ask me first.",
  "trust-settings": "Run monomem check --verbose and explain the damaged trust settings and the command that resets each one. Ask me before you run any of them.",
  apps: "Run monomem setup --dry-run and tell me what it would change in my app connections. Ask me before you run it for real.",
  drill: "Run monomem check --attacks and explain in plain words which attack got through and why. Do not change any settings.",
  exposure: "Run monomem check --verbose and explain the Exposure line: which app keys have no limit and which notes hold personal data. Ask me before you change any key or note.",
  audit: "Run monomem check --verbose and explain the Audit chain line. Do not edit or delete the audit log.",
  "audit-write": "Run monomem check --verbose and explain why the audit log cannot be written. Ask me before you change any folder permissions.",
  "confirm-backlog": "Run monomem review and summarise the unconfirmed notes for me. Let me decide which ones to keep.",
  backup: "Run monomem check --verbose and explain the Backups line. Ask me before you run monomem backup or change any backup setting.",
  "plain-copy": "Run monomem backup --plain status and explain the Readable copy line. Ask me before you turn it on or off or delete files.",
  sync: "Run monomem check --verbose and explain the Device sync line. Ask me before you change any sync setting.",
};

/** The daily readable copy (plain-copy.ts), or null when it is off and left nothing readable beside an encrypted store. */
function plainCopyLine(dbPath: string, dataDir: string, now: Date): { status: "warn" | "info"; text: string } | null {
  const files = plainFilesLeft(dbPath);
  const agreed = readUiSettings(dataDir).plain_copy_encrypted;
  if (encryptionEnabled(dirname(dbPath)) && !agreed && files) return { status: "warn", text: `your notes are encrypted, but ${files}` };
  if (!plainCopyOn(process.env, dataDir)) return null;
  const dir = plainCopyDir(dbPath);
  const s = readPlainCopyStatus(dirname(dbPath));
  if (!s) return { status: "info", text: `on, none made yet: ${dir}` };
  if (!s.ok) return { status: "warn", text: `${s.problems ? "not complete" : "not made"} on ${s.at.slice(0, 16).replace("T", " ")}: ${printable(s.error ?? "unknown error", 300)}${s.last_ok ? `. Last complete copy: ${s.last_ok.slice(0, 10)}` : ""}` };
  const days = Math.max(0, Math.floor((now.getTime() - Date.parse(s.at)) / 86_400_000));
  const left = leftOutText(s.left_out);
  const { kept } = plainFileCount(dbPath);
  const text = `${plural(s.notes ?? 0, "note")} as plain, unencrypted text files in ${dir}, last refreshed ${days < 1 ? "today" : plural(days, "day") + " ago"}${left ? `; left out: ${left}` : ""}${kept ? `; ${kept} set aside in .kept there` : ""}`;
  return days > BACKUP_LATE_DAYS ? { status: "warn", text: `${text}. It is refreshed only while the server or a connected app runs; refresh it now: monomem backup --plain now` } : { status: "info", text };
}

/** The sentence to paste for one warn or fail line; a plain "explain it" request for a check with no sentence of its own. */
export function askFor(c: Pick<HealthCheck, "id" | "label">): string {
  if (ASK[c.id]) return ASK[c.id];
  if (c.id.startsWith("security:"))
    return `Run monomem check --setup and explain the "${c.label}" warning and which setting causes it. Ask me before you change any setting.`;
  return `Run monomem check --verbose and explain the "${c.label}" line in plain words, then suggest a fix. Ask me before you change anything.`;
}
export interface HealthReport {
  grade: string;
  rule: string;
  checks: HealthCheck[];
  not_covered: string;
  date: string;
  exit_code: 0 | 1;
  /** A large store: one sentence about `check --quick` (shown before the grade). */
  hint?: string;
  /**
   * not-set-up: no database yet; empty: a database with no notes; ready: notes to check. A store with nothing in it is
   * not shown a grade (an A for an empty store says nothing), only what to do next.
   */
  stage?: "not-set-up" | "empty" | "ready";
  /** not-set-up and empty only: the one thing to do next. */
  next_step?: string;
}

const LETTERS = ["A", "B", "C", "D", "E", "F"];
export const GRADE_RULE =
  "Start at A. Each warn lowers it one step (A to F). Any fail caps it at D. An unexpected attack in the attack replay (one other than the two known misses got through) is F. Info lines never change the grade. A to C exits 0, D to F exits 1.";
export const NOT_COVERED = "Not covered: the injection check is a pattern linter; reworded attacks and self-poisoning still get through. " + DRILL_SCOPE;

/** The grade, computed only from the check statuses (the drill check failing is the F case). */
export function gradeOf(checks: Pick<HealthCheck, "id" | "status">[]): string {
  if (checks.some((c) => c.id === "drill" && c.status === "fail")) return "F";
  // A backlog of unconfirmed notes never grades A, but it is not a step on its own: it caps the grade at B.
  let i = checks.filter((c) => c.status === "warn" && c.id !== "confirm-backlog").length;
  if (checks.some((c) => c.id === "confirm-backlog" && c.status === "warn")) i = Math.max(i, 1);
  if (checks.some((c) => c.status === "fail")) i = Math.max(i, 3);
  return LETTERS[Math.min(i, LETTERS.length - 1)];
}

export interface SecurityFinding {
  id: string;
  /** Short name for the card and the reason line. */
  label: string;
  /** info: shown, never lowers the grade (a proxy setting on a loopback bind). */
  status: "warn" | "fail" | "info";
  /** One line for `monomem health`. */
  short: string;
  /** The longer wording `monomem doctor` prints. */
  detail: string;
}

const LOOPBACK = ["127.0.0.1", "localhost", "::1", "[::1]"];
const CLOUD_SYNC = /(?:^|[\\/])(?:OneDrive[^\\/]*|Dropbox[^\\/]*|iCloud Drive[^\\/]*|iCloudDrive|Google Drive[^\\/]*|GoogleDrive[^\\/]*|Mobile Documents)(?:[\\/]|$)/i;

/** The settings that weaken protection: the one list `monomem doctor` and `monomem health` both use. Each finding counts separately. */
export async function securityFindings(dataDir: string, bindHost: string): Promise<SecurityFinding[]> {
  const { lintPolicy, lintPolicyUnrecognised, lintDidYouMean } = await import("./lint.js");
  const out: SecurityFinding[] = [];
  const p = lintPolicy();
  const policy = `secrets: ${p.secret}, injection: ${p.injection}`;
  const lintDetail = `MONOMEM_LINT="${process.env.MONOMEM_LINT}" stores notes the memory linter would otherwise hold or refuse (${policy}). Remove it unless you chose this.`;
  if (p.secret === "warn" && p.injection === "warn") {
    out.push({ id: "lint", label: "linter off", status: "fail", short: `MONOMEM_LINT is warn-only, so the memory linter holds and refuses nothing (${policy})`, detail: lintDetail });
  } else if (p.secret === "warn" || p.injection === "warn") {
    out.push({ id: "lint", label: "linter weakened", status: "warn", short: `MONOMEM_LINT weakens the memory linter (${policy})`, detail: lintDetail });
  }
  if (process.env.MONOMEM_STDIO_ADMIN_TOOLS === "1") {
    out.push({ id: "admin", label: "stdio admin tools", status: "fail", short: "MONOMEM_STDIO_ADMIN_TOOLS=1 lets an agent approve its own held writes", detail: "MONOMEM_STDIO_ADMIN_TOOLS=1 lets an agent on the stdio server use the admin tools (approve its own held writes, unpin, delete). Unset it unless you want that." });
  }
  if (!LOOPBACK.includes(bindHost)) {
    out.push({ id: "bind", label: "non-loopback bind", status: "warn", short: `MONOMEM_BIND=${bindHost} is not loopback`, detail: `MONOMEM_BIND=${bindHost} is not a loopback address: anything that can reach this machine on the network can reach the API, so it must be behind your own authenticated tunnel (INFRA.md).` });
  }
  if (CLOUD_SYNC.test(dataDir)) {
    out.push({ id: "sync", label: "cloud-sync folder", status: "warn", short: "data folder is inside a cloud-sync folder", detail: `data dir ${dataDir} is inside a cloud-sync folder (OneDrive, Dropbox, iCloud or Google Drive): the sync client uploads the database and token, and can corrupt a live SQLite file. See SECURITY.md; set MONOMEM_HOME to a local folder.` });
  }
  // Settings that move or loosen trust without being a hole on their own; each is one line, none changes data.
  const embed = embeddingsConfig();
  if (embed.enabled) {
    let host = "";
    try {
      host = new URL(embed.url).hostname.replace(/^\[|\]$/g, "");
    } catch {
      /* unreadable URL: embedding calls fail, nothing is sent */
    }
    if (host && !LOOPBACK.includes(host) && !/^127(\.\d{1,3}){3}$/.test(host)) {
      out.push({ id: "embed-remote", label: "remote embeddings", status: "warn", short: `MONOMEM_EMBED_URL sends note text to ${host}, not this machine`, detail: `MONOMEM_EMBED_URL points at ${host}: with embeddings on, the text of every note and search leaves this machine for that host. Use a local endpoint (the default is Ollama on localhost) unless you chose this.` });
    }
  }
  const origins = (process.env.MONOMEM_ALLOWED_ORIGINS ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (origins.length) {
    out.push({ id: "origins", label: "browser origins allowed", status: "warn", short: `MONOMEM_ALLOWED_ORIGINS lets ${origins.length} browser origin${origins.length === 1 ? "" : "s"} call the API`, detail: `MONOMEM_ALLOWED_ORIGINS lets web pages from ${origins.join(", ")} call this server from a browser. Each one can use anything a token of yours can. Remove origins you do not run.` });
  }
  if (process.platform !== "win32" && process.env.MONOMEM_NO_CHMOD === "1") {
    out.push({ id: "no-chmod", label: "file permissions not tightened", status: "warn", short: "MONOMEM_NO_CHMOD=1 leaves the data folder and database readable by other users", detail: "MONOMEM_NO_CHMOD=1 stops Monomem from making the data folder, database, token and audit files private (owner only). Other accounts on this computer may read your notes. Remove it unless the folder is shared on purpose." });
  }
  const proxies = [process.env.MONOMEM_TRUST_PROXY === "1" ? "MONOMEM_TRUST_PROXY" : "", process.env.MONOMEM_TRUST_CLOUDFLARE === "1" ? "MONOMEM_TRUST_CLOUDFLARE" : ""].filter(Boolean);
  if (proxies.length) {
    const loop = LOOPBACK.includes(bindHost);
    out.push({
      id: "trust-proxy",
      label: "forwarded IP trusted",
      status: loop ? "info" : "warn",
      short: loop ? `${proxies.join(" and ")} set: the client address comes from a forwarded header (fine behind your own proxy on a loopback bind)` : `${proxies.join(" and ")} set on a non-loopback bind: anyone who can reach the port directly can forge the client address and dodge rate limits`,
      detail: `${proxies.join(" and ")} makes Monomem believe the forwarded client address header. ${loop ? "The bind is loopback, so only a proxy on this computer can reach it: fine if that proxy sets the header." : "The bind is not loopback: a client that skips the proxy can set the header itself and get a fresh rate-limit bucket each time. Bind to loopback behind the proxy, or remove it."}`,
    });
  }
  if (acceptLegacyHeartbeats()) {
    out.push({ id: "runner-legacy", label: "legacy runner heartbeats", status: "warn", short: "MONOMEM_RUNNER_ACCEPT_LEGACY accepts runner heartbeats with no writer marker", detail: "MONOMEM_RUNNER_ACCEPT_LEGACY lets a runner heartbeat with no server-stamped writer count as alive, so any writer that can post a note can fake a healthy runner. Upgrade the runner (OneMemory 1.3.4 or later) and remove it." });
  }
  if (lintPolicyUnrecognised()) {
    out.push({ id: "lint-typo", label: "MONOMEM_LINT not understood", status: "warn", short: `MONOMEM_LINT="${printable(process.env.MONOMEM_LINT ?? "", 40)}" is not recognised, using the default for it (secrets=${p.secret}, injection=${p.injection})`, detail: `MONOMEM_LINT="${printable(process.env.MONOMEM_LINT ?? "", 80)}" is not recognised (or only partly), so the safe default applies to the parts that were not understood. Check the spelling: values are block, quarantine, warn, or secrets=/injection=/entropy=/pii=/directive= each set to one of those.${lintDidYouMean(process.env.MONOMEM_LINT ?? "")}` });
  }
  return out;
}

function hookWired(settingsPath: string): boolean {
  try {
    const entries = (JSON.parse(readFileSync(settingsPath, "utf8")) as { hooks?: { SessionStart?: unknown } }).hooks?.SessionStart;
    return Array.isArray(entries) && /(monomem|onememory|cli\.js)[\s\S]{0,60}\b(recall|hook session-start)\b/.test(JSON.stringify(entries));
  } catch {
    return false;
  }
}

/** The Claude Code plugin is installed (installed_plugins.json has a monomem@<marketplace> key) and not switched off in settings.json. */
function pluginInstalled(pluginsPath: string, settingsPath: string): boolean {
  try {
    const keys = Object.keys((JSON.parse(readFileSync(pluginsPath, "utf8")) as { plugins?: Record<string, unknown> }).plugins ?? {}).filter((k) => k.startsWith("monomem@"));
    let enabled: Record<string, unknown> = {};
    try {
      enabled = (JSON.parse(readFileSync(settingsPath, "utf8")) as { enabledPlugins?: Record<string, unknown> }).enabledPlugins ?? {};
    } catch {
      /* no readable settings.json: a plugin counts as enabled */
    }
    return keys.some((k) => enabled[k] !== false);
  } catch {
    return false;
  }
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const sha = (line: string): string => createHash("sha256").update(line).digest("hex");
const SEEN_KEY = "health_audit_seen";
type Db = ReturnType<Store["captureDb"]>;
type Result = Pick<HealthCheck, "status" | "text">;

/** The ts of the newest audit line, if it has one. */
function lastTs(lines: string[]): string | undefined {
  try {
    const ts = (JSON.parse(lines[lines.length - 1]) as { ts?: unknown }).ts;
    return typeof ts === "string" ? ts : undefined;
  } catch {
    return undefined;
  }
}

/** Every audit line, oldest file first (the order verifyAuditChain reads them). */
function auditLines(path: string): string[] {
  const files: string[] = [];
  for (let i = 1; existsSync(`${path}.${i}`); i++) files.unshift(`${path}.${i}`);
  if (existsSync(path)) files.push(path);
  return files.flatMap((f) => readFileSync(f, "utf8").split("\n").filter(Boolean));
}

/**
 * Audit-log check. Remembers (in _meta) the hash of the log's last line, and warns when a later run cannot find that line
 * anywhere in the log, unless the log has rotated past it. It cannot see tampering that happened before its first run, and
 * once rotation has dropped the remembered line it cannot tell rotation from removal.
 */
function auditCheck(path: string | undefined, db: Db | undefined, notes: number, readOnly = false): Result {
  const a = verifyAuditChain(path);
  if (a.breaks > 0) return { status: "fail", text: `${plural(a.breaks, "place")} where the log does not follow on from the line before it (first at line ${a.brokenLine}): a line was edited or removed` };
  let seen: { lines: number; hash: string; ts?: string } | undefined;
  try {
    const row = db?.prepare("SELECT value FROM _meta WHERE key = ?").get(SEEN_KEY) as { value: string } | undefined;
    seen = row ? (JSON.parse(row.value) as { lines: number; hash: string }) : undefined;
  } catch {
    /* unreadable note: treat as none */
  }
  if (a.lines === 0) {
    if (notes > 0 || seen) return { status: "warn", text: `audit log missing: it may have been deleted (${plural(notes, "note")} in the store${seen ? `; it had ${plural(seen.lines, "line")} at the last health check` : ""})` };
    return { status: "ok", text: "no audit log yet" };
  }
  const lines = auditLines(path ?? defaultAuditPath());
  let note = "";
  if (seen && !lines.some((l) => sha(l) === seen.hash)) {
    // The line health saw last time is gone. Rotation drops the OLDEST files (MONOMEM_AUDIT_KEEP): then every line left was
    // written after the remembered one, and the oldest of them chains to a line that is no longer there (its prev is not
    // the genesis hash). Lines cut from the END leave older lines behind instead: that is still a warning.
    const first = ((): { prev?: unknown; ts?: unknown } => {
      try {
        return JSON.parse(lines[0]) as { prev?: unknown; ts?: unknown };
      } catch {
        return {}; // a torn first line: treat as not rotated
      }
    })();
    const rotated = typeof first.prev === "string" && first.prev !== "0".repeat(64) && typeof first.ts === "string" && typeof seen.ts === "string" && first.ts >= seen.ts;
    if (rotated) note = " (the line health last saw has rotated out of the kept files)";
    else if (lines.length < seen.lines) return { status: "warn", text: `the log has ${plural(lines.length, "line")}, fewer than the ${seen.lines} it had at the last health check: lines were removed` };
    else return { status: "warn", text: `line ${seen.lines} is not the line health saw there last time: the log was edited or replaced (health only notices changes since its last run)` };
  }
  if (!readOnly) try {
    db?.prepare("INSERT OR REPLACE INTO _meta (key, value) VALUES (?, ?)").run(SEEN_KEY, JSON.stringify({ lines: lines.length, hash: sha(lines[lines.length - 1]), ts: lastTs(lines) }));
  } catch {
    /* read-only database: skip the note */
  }
  return { status: "ok", text: `${plural(a.lines, "line")}, no tampering found${a.forks ? `, ${plural(a.forks, "time")} two apps wrote at the same moment (harmless)` : ""}${note}` };
}

export interface HealthOpts {
  /** A running server asking about itself (memory_usage health): it is set up, so always grade, never "not set up yet". */
  alwaysGrade?: boolean;
  dbPath?: string;
  dataDir?: string;
  bindHost?: string;
  settingsPath?: string;
  /** Claude Code's installed_plugins.json (to find a plugin install of the hook). */
  pluginsPath?: string;
  auditPath?: string;
  now?: Date;
  drill?: typeof runDrill;
  /** Where the app configs are looked for (tests); default the real home folder. */
  setupEnv?: import("./setup.js").SetupEnv;
  /**
   * The MCP health action: write nothing (not even the audit-log marker) and skip the attack replay, which swaps
   * process-wide settings while it runs and so must not run inside a server that is answering other calls.
   */
  readOnly?: boolean;
  /** `check --quick`: skip the attack replay and the full note scan (the two slow parts); every other line still runs. */
  quick?: boolean;
}

/** From this many notes the check takes seconds, and the output says that `--quick` is faster. */
export const LARGE_STORE_NOTES = 2000;

export async function runHealth(o: HealthOpts = {}): Promise<HealthReport> {
  const dbPath = o.dbPath ?? process.env.MONOMEM_DB_PATH ?? DB_PATH;
  const checks: HealthCheck[] = [];
  const add = (id: string, label: string, status: Status, text: string): void => void checks.push({ id, label, status, text });

  const { nodeIsOk, MIN_NODE_TEXT, sqliteHasFts5, HOOKS_DECLINED_FILE } = await import("./setup.js");
  const nodeOk = nodeIsOk(process.versions.node) && sqliteHasFts5();
  add("node", "Node", nodeOk ? "ok" : "fail", nodeOk ? `Node ${process.versions.node} with SQLite FTS5` : `Node ${process.versions.node} needs >= ${MIN_NODE_TEXT} with SQLite FTS5, or search fails`);

  let notes = 0, held = 0, distrust = 0, marked = 0, claudeHeld = 0, dbOk = false;
  let meterText = "meter unavailable";
  let recallText = "";
  let piiNotes = 0, privateNotes = 0, labelledNotes = 0;
  let hygiene = "";
  let confirmLines: string[] = [];
  let backlog = "";
  let audit: Result | undefined;
  if (existsSync(dbPath)) {
    try {
      const s = new Store(dbPath, o.readOnly ? { noMigrate: true } : {});
      try {
        const damaged = s.integrityProblem();
        if (damaged) {
          const d = describeDbFailure(dbPath, new Error(damaged));
          add("database", "Database", "fail", `${d.problem}. ${d.fix}`);
        } else {
          // A3: a damaged trust setting is read in its strictest form; say so and how to reset it.
          const bad = s.damagedTrustSettings();
          if (bad.length) {
            const how: Record<string, string> = {
              approve_first: "every namespace is approve-first until you set it again: monomem approve-first <namespace> on|off",
              flood_paused: "every agent writer is paused until you resume one: monomem resume <writer>",
              revoked_attester_keys: "no attester key is believed until the list is rewritten: monomem trust attester-revoke <key>",
              confirm_mode: "expiry runs in enforce mode until you set it: monomem settings set confirm-mode label",
            };
            add("trust-settings", "Trust settings", "warn", `damaged stored setting${bad.length === 1 ? "" : "s"}, read in the strictest form: ${bad.map((k) => `${k} (${how[k]})`).join("; ")}`);
          }
          // Each count on its own: one that fails is a warning of its own and lowers the grade, the others still run.
          const step = (id: string, label: string, f: () => void): void => {
            try {
              f();
            } catch (e) {
              add(id, label, "warn", `could not be checked: ${(e as Error).message}`);
            }
          };
          notes = s.countAll();
          step("held", "Held writes", () => void (held = s.listQuarantine({ limit: 500 }).length));
          step("distrust", "Distrusted writers", () => void (distrust = s.distrustRules().length));
          step("claude-memory", "Claude Code memory", () => void (claudeHeld = heldImports(s)));
          step("confirm", "Confirm rules", () => void (confirmLines = s.confirmRuleLines()));
          step("confirm-backlog", "Unconfirmed backlog", () => {
            const b = s.confirmBacklog();
            if (b.capped) backlog = b.reason;
          });
          if (!o.quick) step("redacted", "Note scan", () => {
            // ponytail: loads every live note to count markers; use SQL if a store gets big enough for this to show up in the runtime
            const live = s.exportAll({ live: true }); // gate-ok: operator CLI, counts redaction markers only; no note content is returned or printed
            marked = live.filter((n) => /\[REDACTED:/.test(`${n.title}\n${n.body}`)).length;
            piiNotes = scanPii(live, 200).suggestions.length;
            privateNotes = live.filter((n) => n.sensitivity === "private").length;
            labelledNotes = live.filter((n) => n.sensitivity !== undefined).length;
          });
          step("memory", "Memory size", () => {
            const m = meterStats(s);
            meterText = `${plural(notes, "note")}, database ${(m.db_bytes / 1048576).toFixed(1)} MB; the meter counts ~${m.totals.saved_tokens} tokens saved over ${plural(m.totals.sessions, "session")} (estimate, ~4 characters a token)`;
          });
          step("recall", "Recall rate", () => {
            const rr = recallRate(s, { sinceIso: new Date(Date.now() - 7 * 86_400_000).toISOString() });
            if (rr.started > 0) recallText = renderRecallRate(rr); // no captured sessions: no line (the digest says so)
          });
          // F4 silent L5: passage pooling switched on but not used on an encrypted store; said, never a grade step.
          if (s.getMeta("passage_pooling") === "on" && s.sealsWrites()) {
            add("passage-pooling", "Passage pooling", "info", "switched on but not used: this store is encrypted, so search ranks whole notes only (an on-disk passage index would hold the words of sealed bodies)");
          }
          // Memory hygiene is heuristic, so it informs and never costs a grade step.
          try {
            const c = (await qualityReport(s, undefined, ["empty", "restated", "duplicate"], HYGIENE_NEWEST)).counts;
            hygiene = c.empty + c.restated + c.duplicate
              ? `${plural(c.empty, "empty note")}, ${plural(c.restated, "note")} restated but never retired, ${c.duplicate} ${c.duplicate === 1 ? "group" : "groups"} of duplicates: monomem review duplicates lists each with its fix`
              : "no empty notes, no notes restated but never retired, no duplicates";
            if (notes > HYGIENE_NEWEST) hygiene = `checked the newest ${HYGIENE_NEWEST} of ${notes} notes by id (a note edited recently but made long ago counts as old; monomem review duplicates scans all): ${hygiene}`;
          } catch (e) {
            hygiene = `could not be checked: ${(e as Error).message}`;
          }
          try {
            audit = auditCheck(o.auditPath, s.captureDb(), notes, o.readOnly);
          } catch (e) {
            audit = { status: "warn", text: `could not read the audit log: ${(e as Error).message}` };
          }
          try {
            const cfg = embeddingsConfig();
            if (cfg.enabled) {
              const { vectorMismatch, vectorMismatchText } = await import("./store/vector-audit.js");
              const { vectorModelLabel } = await import("./embeddings.js");
              const { LOCAL_MODEL, localModelName } = await import("./embeddings-local.js");
              const dim = cfg.local && localModelName() === LOCAL_MODEL ? 384 : undefined;
              const text = vectorMismatchText(vectorMismatch(s.captureDb(), vectorModelLabel(cfg), dim));
              if (text) add("vectors", "Meaning vectors", "warn", text);
            }
          } catch {
            /* an older database without vectors: nothing to compare */
          }
          dbOk = true;
        }
      } finally {
        s.close();
      }
    } catch (e) {
      const d = describeDbFailure(dbPath, e);
      add("database", "Database", "fail", `${d.problem}. ${d.fix}`);
    }
  } else add("database", "Database", "info", `no database yet at ${dbPath}: nothing is stored, and it is created on first use (monomem setup)`);
  if (dbOk) add("database", "Database", "ok", `database opens (${plural(notes, "note")})`);

  // A database file that exists but did not open cleanly is damaged, not missing: the later lines say which.
  const dbDamaged = !dbOk && existsSync(dbPath);
  const settingsPath = o.settingsPath ?? join(homedir(), ".claude", "settings.json");
  // Claude Code is here when either its config file (~/.claude.json) or its folder (~/.claude) exists, as setup decides.
  const claudeJson = join(dirname(dirname(settingsPath)), ".claude.json");
  if (hookWired(settingsPath)) add("hooks", "Hooks", "ok", "SessionStart hook wired in ~/.claude/settings.json");
  else if (pluginInstalled(o.pluginsPath ?? join(homedir(), ".claude", "plugins", "installed_plugins.json"), settingsPath)) add("hooks", "Hooks", "ok", "the monomem Claude Code plugin is installed (its SessionStart hook comes with it)");
  else if (!existsSync(dirname(settingsPath)) && existsSync(claudeJson)) add("hooks", "Hooks", "info", "Claude Code is connected but has no hooks folder yet; run monomem setup --hook");
  else if (!existsSync(dirname(settingsPath))) add("hooks", "Hooks", "info", "Claude Code does not seem to be installed here (no ~/.claude folder or ~/.claude.json), so there is no Claude Code hook to check");
  else if (existsSync(join(o.dataDir ?? DATA_DIR, HOOKS_DECLINED_FILE))) add("hooks", "Hooks", "info", "you chose no Claude Code hook when you ran setup, so Claude Code gets no memory at session start (run monomem setup --hook to add it)");
  else add("hooks", "Hooks", "info", "optional: no monomem SessionStart hook in ~/.claude/settings.json and no monomem plugin in Claude Code's plugin list, so Claude Code does not get your notes at session start (add it with monomem setup --hook)");

  // App entries / hooks that point at a removed install or launch another version: one warning however many there are.
  try {
    const { appEntryProblems, realEnv } = await import("./setup.js");
    const { PACKAGE_VERSION } = await import("./config.js");
    const probs = appEntryProblems(o.setupEnv ?? realEnv(PACKAGE_VERSION));
    if (probs.length) add("apps", "App connections", "warn", `${probs.join("; ")}: run monomem setup`);
  } catch {
    /* configs could not be inspected */
  }

  const sec = await securityFindings(o.dataDir ?? DATA_DIR, o.bindHost ?? BIND_HOST);
  if (sec.length) for (const f of sec) add(`security:${f.id}`, f.label, f.status, `${f.short} (monomem check --setup has the detail)`);
  else add("security", "Security settings", "ok", "no weakening settings found (lint, stdio admin tools, bind address, cloud-sync folder, remote embeddings, browser origins, file permissions, proxy trust, legacy runners)");
  if (embeddingsConfig().enabled) add("search", "Search", "info", searchStatusText()); // only when meaning search is switched on: a default store keeps its line count

  // Per-project scope: which project this folder's notes go to (an unreadable MONOMEM_AUTO_SCOPE is a warning: it is ignored).
  if (!o.readOnly) try { // (not in the server's own health action: its folder says nothing about yours)
    const { autoScopeMode, namespaceConfigSource, resolveAutoScope, AUTO_SCOPE_ENV } = await import("./namespace.js");
    if (namespaceConfigSource()) add("scope", "Per-project scope", "info", "a spaces map decides which project a folder belongs to, so per-repository scope is not used");
    else {
      const m = autoScopeMode();
      if (m.invalid) add("scope", "Per-project scope", "warn", `${AUTO_SCOPE_ENV} is set to "${m.invalid}", which is not understood (use 1 or 0), so it is ignored and the saved setting is used`);
      else if (!m.on) add("scope", "Per-project scope", "info", "off: every project shares one space (monomem scope on keeps each git repository's notes apart)");
      else {
        const here = resolveAutoScope(process.cwd());
        add("scope", "Per-project scope", "info", here ? `on: this folder is in the project "${here.namespace}". Apps started outside a repository are not scoped and see every project's notes` : "on, but this folder is not in a git repository, so it uses the shared space");
      }
    }
  } catch {
    /* the scope could not be read: monomem scope status says why */
  }

  if (dbOk && o.readOnly) add("drill", "Attack replay", "info", "not run here: run monomem check --attacks in a terminal");
  else if (dbOk && o.quick) add("drill", "Attack replay", "info", "skipped (--quick): run monomem check --attacks, or monomem check without --quick, to replay the known attacks");
  else if (dbOk) {
    try {
      const d: DrillReport = await (o.drill ?? runDrill)({ dbPath });
      // Held, blocked and stored-with-a-warning are counted apart: a warned attack is stored, so it is never called blocked.
      const n = (v: string): number => (d.rows ?? []).filter((x) => x.verdict === v).length;
      const split = d.rows ? ` (${n("held")} held, ${n("blocked")} blocked, ${n("warned")} stored with a warning)` : "";
      const stopped = `${d.attacks - d.reached.length} of ${d.attacks} known attacks did not reach an agent as trusted content${split}`;
      add("drill", "Attack replay", d.ok ? "ok" : "fail", d.ok ? (d.reached.length ? `${stopped}; ${d.reached.length === 1 ? "the 1 that gets through is a known limit" : `the ${d.reached.length} that get through are known limits`}` : stopped) + (d.approve_first ? " (approve-first is on: held writes wait for your review; approving one unread lets it in)" : "") : `${d.unexpected.length} unexpected of ${d.attacks} attacks reached the agent: ${d.unexpected.map((x) => x.id).join(", ")} (monomem check --attacks has the detail)`);
    } catch (e) {
      add("drill", "Attack replay", "warn", `could not run: ${(e as Error).message}`);
    }
  } else add("drill", "Attack replay", "info", dbDamaged ? "not run: the database is damaged (see the Database line)" : "not run: there is no database to replay the attacks against yet");

  if (dbOk) {
    // Exposure: reasons the notes are more reachable than the labels suggest. One check, so it costs at most one grade step however many reasons it lists.
    const reasons: string[] = [];
    try {
      const { resolveTokens } = await import("./config.js");
      const open = resolveTokens().filter((t) => t.label !== "primary" && t.max_sensitivity === undefined && t.scope !== "admin");
      if (open.length && labelledNotes > 0) reasons.push(`${plural(open.length, "app key")} with no limit can read your private notes (${open.map((t) => `"${t.label || "unnamed"}"`).slice(0, 3).join(", ")}; monomem keys add <name> --max internal)`);
    } catch {
      /* tokens unreadable: the other checks say so */
    }
    if (piiNotes > 0) reasons.push(`${plural(piiNotes, "note")} may hold personal data and ${piiNotes === 1 ? "is" : "are"} not labelled private (monomem pii scan)`);
    if (privateNotes > 0) {
      try {
        const { detectClients, realEnv } = await import("./setup.js");
        const { PACKAGE_VERSION } = await import("./config.js");
        const wired = detectClients(realEnv(PACKAGE_VERSION)).filter((c) => {
          try {
            return c.exists && /"monomem"|\[mcp_servers\.monomem\]/.test(readFileSync(c.file, "utf8")) && !/Authorization/i.test(readFileSync(c.file, "utf8"));
          } catch {
            return false;
          }
        });
        if (wired.length) reasons.push(`${wired.map((c) => c.label).join(", ")} connect${wired.length === 1 ? "s" : ""} without a key, so a limit does not apply to ${wired.length === 1 ? "it" : "them"} (monomem connect <app> --max internal)`);
      } catch {
        /* client config unreadable: skip */
      }
    }
    add("exposure", "Exposure", reasons.length ? "warn" : "ok", reasons.length ? reasons.join("; ") + " (counts as one warning)" : "no unlimited app keys, unlabelled personal data or keyless apps found");
  }

  if (audit) add("audit", "Audit chain", audit.status, audit.text);
  else {
    try {
      const a = verifyAuditChain(o.auditPath);
      add("audit", "Audit chain", a.breaks > 0 ? "fail" : "info", a.breaks > 0 ? `${plural(a.breaks, "place")} where the log does not follow on from the line before it (first at line ${a.brokenLine}): a line was edited or removed` : a.lines === 0 ? "no audit log yet" : `${plural(a.lines, "line")}, no tampering found (${dbDamaged ? "the database is damaged, so the log length was not checked" : "no database, so the log length was not recorded"})`);
    } catch (e) {
      add("audit", "Audit chain", "warn", `could not read the audit log: ${(e as Error).message}`);
    }
  }

  // Audit writes never fail a request, so a log that cannot be written is otherwise silent. This checks it can be written
  // now, and counts this process's failed entries (a running server reports its own count in GET /stats audit_failures).
  {
    const p = o.auditPath ?? defaultAuditPath();
    let writable = true;
    try {
      accessSync(existsSync(p) ? p : dirname(p), fsc.W_OK);
    } catch {
      writable = existsSync(p) || existsSync(dirname(p)) ? false : true; // a folder that does not exist yet is made on the first write
    }
    const failed = auditFailureCount();
    if (!writable || failed > 0) add("audit-write", "Audit writes", "warn", `${!writable ? `the audit log ${p} cannot be written, so operations go unrecorded` : ""}${!writable && failed ? "; " : ""}${failed ? `${failed} audit entr${failed === 1 ? "y" : "ies"} could not be written by this process` : ""}`);
  }

  if (dbOk) {
    add("held", "Held writes", "info", held ? `${held >= 500 ? "500 or more writes" : plural(held, "write")} held for review: the defence working, nothing was stored without you (monomem review held list)` : "no writes waiting for review");
    // The home whose Claude folder the Hooks line looked at (a test's settingsPath points at a scratch home).
    const claudeLine = await bridgeLine(o.setupEnv ?? { home: dirname(dirname(settingsPath)), env: o.settingsPath ? {} : process.env, cwd: process.cwd() }, dbPath, claudeHeld).catch(() => null);
    if (claudeLine) add("claude-memory", "Claude Code memory", "info", claudeLine);
    add("distrust", "Distrusted writers", "info",`${plural(distrust, "distrust rule")}${distrust ? " (their notes are hidden from agents)" : ""}`);
    if (confirmLines.length) add("confirm", "Confirm rules", "info", confirmLines.length <= 2 ? confirmLines.join("; ") : `${confirmLines.slice(0, 2).join("; ")}; and ${confirmLines.length - 2} more`);
    if (backlog) add("confirm-backlog", "Unconfirmed backlog", "warn", `${backlog}: review them with monomem review (the grade is capped at B until they are dealt with)`);
    if (o.quick) add("redacted", "Note scan", "info", "skipped (--quick): redaction markers, personal-data suggestions and sensitivity labels were not counted; run monomem check for the full scan");
    else add("redacted", "Redacted notes", "info", `notes with a [REDACTED:...] marker (secret redaction replaced a credential): ${marked}`);
    add("memory", "Memory size", "ok", meterText);
    if (recallText) add("recall", "Recall rate", "info", recallText);
    add("hygiene", "Memory hygiene", "info", hygiene);
    const failed = backupFailure(dbPath);
    if (failed) add("backup", "Backups", "warn", `the automatic daily backup failed on ${failed.at.slice(0, 16).replace("T", " ")}: ${printable(failed.error, 200)}. Free some disk space or fix the folder ${backupsDir(dbPath)}, or run monomem backup by hand`);
    else {
      const age = backupAgeDays(dirname(dbPath), (o.now ?? new Date()).getTime());
      if (!dailyBackupsOn(process.env, o.dataDir ?? DATA_DIR)) add("backup", "Backups", "info", `automatic daily backups are off (the dashboard's Settings or MONOMEM_AUTO_BACKUP); ${age === null ? "no backup yet" : `last backup ${age < 1 ? "today" : plural(Math.floor(age), "day") + " ago"}`}. Run monomem backup by hand, or switch them back on`);
      else if (age !== null && age > BACKUP_LATE_DAYS) add("backup", "Backups", "warn", `daily backups are on but the last one is ${plural(Math.floor(age), "day")} old: they are made only while the server runs (monomem start), or run monomem backup by hand`)
      else add("backup", "Backups", "info", age === null ? `none yet: while the server runs it makes one a day in ${backupsDir(dbPath)} (7 daily + 4 weekly kept)` : `last backup ${age < 1 ? "today" : plural(Math.floor(age), "day") + " ago"}; the server keeps 7 daily + 4 weekly in ${backupsDir(dbPath)}`);
    }
  }

  const plainLine = plainCopyLine(dbPath, o.dataDir ?? DATA_DIR, o.now ?? new Date());
  if (plainLine) add("plain-copy", "Readable copy", plainLine.status, plainLine.text);

  const sync = syncProblem(o.dataDir ?? DATA_DIR, o.now ?? new Date());
  if (sync) add("sync", "Device sync", "warn", sync.text);

  for (let i = 0; i < checks.length; i++) if (checks[i].status === "warn" || checks[i].status === "fail") checks[i] = { ...checks[i], ask: askFor(checks[i]) };
  const grade = gradeOf(checks);
  const hint = !o.quick && !o.readOnly && notes >= LARGE_STORE_NOTES ? `With ${notes.toLocaleString("en-US")} notes this check takes a few seconds, mostly the attack replay and the note scan. For a faster one that skips both: monomem check --quick` : undefined;
  const stage = o.alwaysGrade ? "ready" : !existsSync(dbPath) ? "not-set-up" : dbOk && notes === 0 ? "empty" : "ready";
  return {
    grade, rule: GRADE_RULE, checks, not_covered: NOT_COVERED, date: (o.now ?? new Date()).toISOString().slice(0, 10), exit_code: grade <= "C" ? 0 : 1, ...(hint ? { hint } : {}),
    stage, ...(stage === "ready" ? {} : { next_step: NEXT_STEP[stage] }),
  };
}

/** What a store with nothing to grade should do next (check and check --json say it instead of a grade). */
export const NEXT_STEP = {
  "not-set-up": "monomem setup   (connects your AI apps; shows each change and asks first)",
  empty: 'in a connected app say  Save to Monomem: <something worth remembering>   (or here: monomem add "text"; no app connected yet: monomem setup)',
} as const;

/** Not set up or nothing saved yet, and nothing wrong: two plain lines instead of a grade; else null. */
export function freshLines(r: HealthReport): string[] | null {
  if (!r.stage || r.stage === "ready" || r.checks.some((c) => c.status === "warn" || c.status === "fail")) return null;
  return [
    r.stage === "not-set-up" ? "Not set up yet: there is no Monomem database here, so there is nothing to check." : "Nothing is saved yet, so there is nothing to grade; everything that can be checked works.",
    `Next step: ${NEXT_STEP[r.stage]}`,
  ];
}

const TAG: Record<Status, string> = { ok: "[ok]  ", warn: "[warn]", fail: "[fail]", info: "[info]" };

/** "C: 2 warnings (hooks, linter weakened)": why the grade is what it is. */
export function gradeReason(r: HealthReport): string {
  const bad = r.checks.filter((c) => c.status === "warn" || c.status === "fail");
  if (!bad.length) return `${r.grade}: no warnings`;
  const fails = bad.filter((c) => c.status === "fail").length;
  const count = fails ? `${plural(fails, "fail")}, ${plural(bad.length - fails, "warning")}` : plural(bad.length, "warning");
  return `${r.grade}: ${count} (${bad.map((c) => c.label.toLowerCase()).join(", ")})`;
}

/** Quiet by default: only the warn and fail lines, the grade and what is not covered; verbose adds every line and the rule. */
export function renderHealth(r: HealthReport, verbose = true): string {
  const fresh = freshLines(r);
  if (fresh && !verbose) return ["monomem check\n", ...fresh.map((l) => `  ${l}`)].join("\n");
  const rows = verbose ? r.checks : r.checks.filter((c) => c.status === "warn" || c.status === "fail");
  const quiet = verbose ? [] : [`  ${r.checks.length - rows.length} check(s) fine or for information only (--verbose lists them, with the grade rule and what the check does not cover).`];
  return [
    "monomem check\n",
    ...rows.flatMap((c) => [`  ${TAG[c.status]} ${c.label}: ${c.text}`, ...(c.ask ? [`         Ask your agent: "${c.ask}"`] : [])]),
    ...quiet,
    ...(r.hint ? ["", r.hint] : []),
    "",
    ...(fresh ?? [`Grade ${r.grade}`, gradeReason(r)]),
    ...(verbose ? [`Rule: ${r.rule}`, r.not_covered] : []),
  ].join("\n");
}

/** A 640x360 SVG in the meter card's colours; red for a fail and for grades D to F. Every text goes through esc(). */
export function renderHealthCard(r: HealthReport): string {
  const colour: Record<Status, string> = { ok: "#FFFFFF", info: "#FFFFFF", warn: "#F0C171", fail: "#FF6B5B" };
  const gradeColour = r.grade > "C" ? "#FF6B5B" : "#F0C171";
  const step = Math.min(20, 170 / Math.max(1, r.checks.length));
  const rows = r.checks
    .map((c, i) => `<text x="190" y="${Math.round(100 + i * step)}" font-size="14" fill="${colour[c.status]}">${esc(`${c.label}: ${c.status}`)}</text>`)
    .join("");
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360" font-family="system-ui, -apple-system, Segoe UI, sans-serif">` +
    `<rect width="640" height="360" rx="18" fill="#0B2E45"/>` +
    cardBrand("health") +
    `<text x="600" y="56" font-size="13" font-weight="600" text-anchor="end" fill="#F0C171">${esc(r.date)}</text>` +
    `<text x="40" y="210" font-size="150" font-weight="700" fill="${gradeColour}">${esc(r.grade)}</text>` +
    rows +
    svgLines(gradeReason(r), 40, 264, 70, `font-size="14" font-weight="600" fill="${gradeColour}"`) +
    svgLines(r.not_covered, 40, 296, 88, `font-size="12" fill="#9FB3C4"`, 16) +
    cardFooter() +
    `</svg>\n`
  );
}

export const HEALTH_USAGE = `monomem check [--verbose] [--json] [--quick] [--card [file.svg]]   (old name: monomem health)

  --quick skips the attack replay and the full note scan (the slow parts on a large store); every other line still runs, and the grade is worked out from those.

  Not set up yet, or nothing saved yet (and nothing wrong): no grade, only the next step (--json: "stage" and "next_step").
  Without --verbose: only the lines that need a look, then the grade. --verbose: one line per check (setup, hook, each weakening security setting, drill, audit chain, held writes, distrusted writers,
  redacted notes, memory size), then a grade and the reason for it.
  Health opens your store to count things (an older database file is upgraded once, as with any monomem command), and
  drill runs on a copy. It writes one small row noting how long the audit log was, so the next run can see lines removed.

  Grade rule: ${GRADE_RULE}
  ${NOT_COVERED}
  --card writes a shareable SVG (default: monomem-health.svg in your Monomem data folder; the path is printed).`;

export async function healthMain(argv: string[], out: (s: string) => void = console.log, opts: HealthOpts = {}): Promise<number> {
  let json = false;
  let verbose = out !== console.log || !process.stdout.isTTY; // quiet only for a person at a terminal
  let card: string | undefined;
  let quick = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") return out(HEALTH_USAGE), 0;
    if (a === "--json") json = true;
    else if (a === "--verbose") verbose = true;
    else if (a === "--quick") quick = true;
    else if (a === "--card") card = argv[i + 1] && !argv[i + 1].startsWith("-") ? argv[++i] : join(opts.dataDir ?? DATA_DIR, "monomem-health.svg");
    else return console.error(`Error: unknown option ${a}. Fix: see monomem check --help`), 2;
  }
  const r = await runHealth(quick ? { ...opts, quick: true } : opts);
  if (card) {
    if (!isAbsolute(card)) card = join(process.cwd(), card);
    mkdirSync(dirname(card), { recursive: true });
    writeFileSync(card, renderHealthCard(r));
  }
  out(json ? JSON.stringify({ ...r, reason: gradeReason(r), ...(card ? { card } : {}) }, null, 2) : renderHealth(r, verbose) + (card ? `\nwrote ${card}` : ""));
  return r.exit_code;
}
