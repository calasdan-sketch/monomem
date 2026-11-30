// `monomem setup`: connect Monomem to Claude Code, Claude Desktop, Cursor, Codex CLI, Gemini CLI, Muse, VS Code, Zed and the
// apps in setup/targets.ts (Windsurf, Devin, Kiro, Cline CLI, Copilot CLI, Antigravity, Qwen Code, OpenCode, Kilo Code)
// without hand-editing JSON (or TOML, for Codex).
//
// The promises, in the order a nervous person would ask for them:
//   * It shows a plain-language plan and the exact lines it will change BEFORE touching anything (`--dry-run` stops there).
//   * It writes only after you type y (`--yes` skips the question; the backup is made either way).
//   * Every file it changes is copied first (<file>.monomem-backup-<time>) and written atomically (temp file + rename).
//   * It changes ONLY the Monomem entry. Other servers, other settings, comments, number formats, line endings and
//     key order stay byte for byte as they were (see jsonc-edit.ts). Nothing is ever deleted except the old
//     "claude-bridge" entry you agree to migrate; the old install folder and its database are never touched.
//   * `setup --undo` puts it back.
// Files are re-read right before the write and the edit is re-applied to what is there NOW, because Claude Code rewrites
// ~/.claude.json while it runs; a change made in between is kept, not overwritten.

import { copyFileSync, existsSync, rmSync, writeFileSync, fsyncSync, closeSync, openSync, mkdirSync, readFileSync, lstatSync, realpathSync, renameSync, statSync, unlinkSync, writeSync, chmodSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes, createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { applyOps, getMember, getPath, JsonEditError, opsAreApplied, parseDoc, parseJsonc, type Op } from "./jsonc-edit.js";
import { applyTomlOps, findTable, hasServer, tomlOpsApplied } from "./toml-table.js";
import { applyLegacyEnv, homeDataDir } from "./legacy-env.js";
import { EMBEDDINGS_OFFER_ENV, embeddingsSetupLine } from "./embeddings-offer.js";
import { privateDir } from "./private-dir.js";
import { addToPath, installDir, pathPlan, removeFromPath, samePath, windowsUserPath, type PathEntry } from "./install.js";
import { subagentMemoryOn } from "./prompt/switches.js";
import { planCursorHook } from "./setup/cursor-hook.js";
import { EXTRA_CLIENT_IDS, EXTRA_TARGETS, extraFound, extraTarget, shapeEntry, stdView } from "./setup/targets.js";
import { SELF_CLI, quoteShellArg, selfCommand, selfFacts, selfShellLine, type SelfFacts, type SelfMode } from "./self.js";

// ---- environment (injectable, so tests never touch a real configuration) ---------------------------------------------

export interface SetupEnv {
  home: string;
  platform: NodeJS.Platform;
  /** The process environment (APPDATA, CLAUDE_CONFIG_DIR, MONOMEM_*). */
  env: NodeJS.ProcessEnv;
  cwd: string;
  nodeVersion: string;
  execPath: string;
  /** Absolute path of this package's cli.js (the executable itself in the single-exe build). */
  cliPath: string;
  /** How this copy is packaged (self.ts); absent = "npm". */
  mode?: SelfMode;
  version: string;
  now: () => Date;
  /**
   * A global `npm i -g monomem` of THIS version (a stable cli.js path). Only looked for when setup runs from the npx cache:
   * undefined = not looked up yet, null = looked up and not found.
   */
  globalCliPath?: string | null;
  /** The Windows per-user Path value (install.ts). Tests inject a fake; unset = the real one, read only in bundle mode. */
  userPath?: import("./install.js").UserPathIO;
}

/** Expand Windows 8.3 short names (PROGRA~1) and symlinks to the real long path; keep the input if that is impossible. */
export function longPath(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

export function realEnv(version: string, cliPath: string = SELF_CLI): SetupEnv {
  return {
    home: homedir(),
    platform: process.platform,
    env: process.env,
    cwd: process.cwd(),
    nodeVersion: process.versions.node,
    execPath: longPath(process.execPath),
    cliPath: longPath(cliPath),
    mode: selfFacts().mode,
    version,
    now: () => new Date(),
  };
}

export interface SetupIO {
  out(line: string): void;
  err(line: string): void;
  /** Ask a question; resolves with the typed answer. */
  ask(prompt: string): Promise<string>;
  interactive: boolean;
}

export interface SetupOptions {
  dryRun: boolean;
  yes: boolean;
  undo: boolean;
  /** "ask" (default), "yes" (--hook), "no" (--no-hook). */
  hook: "ask" | "yes" | "no";
  /** Automatic memory hooks: "ask" (default), "yes" (--capture), "no" (--no-capture). */
  capture?: "ask" | "yes" | "no";
  /** Restrict to these clients (CLIENT_IDS). */
  only?: string[];
  /** Also add to ./.mcp.json in the current folder. */
  project: boolean;
  /** Use this database for the new entry (default: the standard one, or the old one when migrating). */
  db?: string;
  /** A data folder other than ~/.monomem (from MONOMEM_HOME in this shell): written into each app entry's env too. */
  home?: string;
  noTestNote: boolean;
  noDoctor: boolean;
  /** Print every line of the closing check (default: only what needs a look, plus one count line). */
  verbose?: boolean;
  /** "auto" (default), "node" (absolute node + cli.js) or "npx". */
  command: "auto" | "node" | "npx";
  /** Wire the app to the running HTTP server with its own key (so its sensitivity limit applies) instead of the stdio command. */
  httpEntry?: { url: string; headers: Record<string, string> };
  /** `connect` calls setup for one app: skip the version banner and the list of every app found. */
  terse?: boolean;
  /** Replace a config file that exists but is completely empty (0 bytes), which may be a half-written one. */
  forceEmpty: boolean;
  /** Remove an old (`onememory` / `claude-bridge`) entry that sits beside a `monomem` one. Only ever set after a typed yes. */
  removeOld?: boolean;
  /** A local Ollama with nomic-embed-text was found (embeddings-offer.ts): new app entries get MONOMEM_EMBEDDINGS=auto. */
  embeddings?: boolean;
  /** Bundle mode: put the install folder on PATH. "ask" (default: part of the plan you say y to; --yes leaves it out), "yes" (--path), "no" (--no-path). */
  path?: "ask" | "yes" | "no";
  /** `--action-guard`: only add the opt-in action guard hook to Claude Code (action-guard-setup.ts), nothing else. */
  actionGuard?: boolean;
}

export const DEFAULT_OPTIONS: SetupOptions = { dryRun: false, yes: false, undo: false, hook: "ask", project: false, noTestNote: false, noDoctor: false, command: "auto", forceEmpty: false };

const EMPTY_FILE_MSG = (file: string): string =>
  `${file} exists but is completely empty (0 bytes). A program may have been cut off while saving it, and replacing it could lose settings. Look for a backup next to it, or if you are sure it is empty run setup again with --force-empty.`;

export const CLIENT_IDS = ["claude-code", "claude-desktop", "cursor", "codex", "gemini", "muse", "vscode", "zed", ...EXTRA_CLIENT_IDS, "project"] as const;
export type ClientId = (typeof CLIENT_IDS)[number];

// ---- detection ---------------------------------------------------------------------------------------------------------

export interface ClientTarget {
  id: ClientId;
  label: string;
  file: string;
  exists: boolean;
  /** The app looks installed (its config folder exists) even when the file does not yet. */
  present: boolean;
}

export function claudeDir(e: SetupEnv): string {
  const c = e.env.CLAUDE_CONFIG_DIR?.trim();
  return c ? resolve(c) : join(e.home, ".claude");
}

const appData = (e: SetupEnv): string => e.env.APPDATA?.trim() || join(e.home, "AppData", "Roaming");
const xdgConfig = (e: SetupEnv): string => e.env.XDG_CONFIG_HOME?.trim() || join(e.home, ".config");
export const codexDir = (e: SetupEnv): string => (e.env.CODEX_HOME?.trim() ? resolve(e.env.CODEX_HOME.trim()) : join(e.home, ".codex"));

export function detectClients(e: SetupEnv): ClientTarget[] {
  const out: ClientTarget[] = [];
  const cfgDir = e.env.CLAUDE_CONFIG_DIR?.trim();
  const ccFile = cfgDir ? join(resolve(cfgDir), ".claude.json") : join(e.home, ".claude.json");
  out.push({ id: "claude-code", label: "Claude Code", file: ccFile, exists: existsSync(ccFile), present: existsSync(ccFile) || existsSync(claudeDir(e)) });
  let desk: string;
  if (e.platform === "win32") desk = join(appData(e), "Claude", "claude_desktop_config.json");
  else if (e.platform === "darwin") desk = join(e.home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  else desk = join(xdgConfig(e), "Claude", "claude_desktop_config.json");
  out.push({ id: "claude-desktop", label: "Claude Desktop", file: desk, exists: existsSync(desk), present: existsSync(desk) || existsSync(dirname(desk)) });
  // Claude Desktop from the Microsoft Store (MSIX) reads its config from its package's virtualised AppData instead.
  if (e.platform === "win32") {
    const pkgs = join(e.env.LOCALAPPDATA?.trim() || join(e.home, "AppData", "Local"), "Packages");
    let names: string[] = [];
    try {
      names = readdirSync(pkgs).filter((n) => n.startsWith("Claude_"));
    } catch {
      /* no Packages folder */
    }
    for (const n of names) {
      const f = join(pkgs, n, "LocalCache", "Roaming", "Claude", "claude_desktop_config.json");
      if (existsSync(f) || existsSync(dirname(f))) out.push({ id: "claude-desktop", label: "Claude Desktop (Microsoft Store)", file: f, exists: existsSync(f), present: true });
    }
  }
  const cur = join(e.home, ".cursor", "mcp.json");
  out.push({ id: "cursor", label: "Cursor", file: cur, exists: existsSync(cur), present: existsSync(cur) || existsSync(dirname(cur)) });
  const add = (id: ClientId, label: string, file: string, dir = dirname(file)): void => void out.push({ id, label, file, exists: existsSync(file), present: existsSync(file) || existsSync(dir) });
  add("codex", "Codex CLI", join(codexDir(e), "config.toml"));
  add("gemini", "Gemini CLI", join(e.home, ".gemini", "settings.json"));
  // Muse documents only ~/.config/muse (or $XDG_CONFIG_HOME/muse); on Windows it runs under WSL2, so a native Windows
  // path is unverified and the same ~/.config path is used.
  add("muse", "Muse", join(xdgConfig(e), "muse", "settings.json"));
  add("vscode", "VS Code", join(e.platform === "win32" ? appData(e) : e.platform === "darwin" ? join(e.home, "Library", "Application Support") : xdgConfig(e), "Code", "User", "mcp.json"));
  add("zed", "Zed", e.platform === "win32" ? join(appData(e), "Zed", "settings.json") : join(xdgConfig(e), "zed", "settings.json"));
  for (const t of EXTRA_TARGETS) out.push({ id: t.id, label: t.label, ...extraFound(e, t) });
  const proj = join(e.cwd, ".mcp.json");
  out.push({ id: "project", label: "This folder's .mcp.json", file: proj, exists: existsSync(proj), present: existsSync(proj) });
  return out;
}

/** 1.5.0: the app config files that exist and hold an Authorization header (an app key in plain text). Used by `monomem doctor`. */
export function appKeyFiles(e: SetupEnv): string[] {
  return detectClients(e)
    .filter((t) => HTTP_CAPABLE.includes(t.id) && t.exists)
    .filter((t) => {
      try {
        return /"authorization"/i.test(readFileSync(t.file, "utf8"));
      } catch {
        return false;
      }
    })
    .map((t) => t.file);
}

// ---- the entry we write ------------------------------------------------------------------------------------------------

export interface ServerEntry {
  type?: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  [k: string]: unknown;
}

/** Is this process running from the npx cache (which is deleted from time to time)? */
export function runningFromNpxCache(cliPath: string): boolean {
  return /[\\/]_npx[\\/]/.test(cliPath);
}

/** Marker file (in the data folder) that setup writes when the person said no to the Claude Code hook, so `monomem health` can say so. */
export const HOOKS_DECLINED_FILE = "setup-hooks-declined";

/** From the npx cache: is the same version also installed globally? Returns that cli.js, a path that is not deleted from time to time. */
export function detectGlobalCli(e: SetupEnv): string | undefined {
  try {
    // One command string on Windows (npm is a .cmd file there, so it needs a shell): the args-array form with shell:true prints Node's DEP0190 warning, which looks like a bug to a newcomer.
    const r = e.platform === "win32" ? spawnSync("npm root -g", { encoding: "utf8", shell: true, timeout: 15_000 }) : spawnSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 15_000 });
    const root = r.status === 0 ? (String(r.stdout).trim().split("\n").pop() ?? "").trim() : "";
    if (!root) return undefined;
    const pkg = join(root, "monomem");
    const cli = join(pkg, "dist", "src", "cli.js");
    const v = (JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version?: string }).version;
    return v === e.version && existsSync(cli) ? longPath(cli) : undefined;
  } catch {
    return undefined;
  }
}

/** True when the hooks for the person and the agent wait on would go through npx (about 1 s slower on every prompt and every Read). */
export function syncHooksUseSlowNpx(e: SetupEnv, opts: Pick<SetupOptions, "command">): boolean {
  return (opts.command === "npx" || (opts.command === "auto" && runningFromNpxCache(e.cliPath))) && !(opts.command === "auto" && e.globalCliPath);
}

export const NPX_LATENCY_NOTE = (version: string): string =>
  "Speed: you started setup with npx, so the hooks that run on every prompt and every file read would go through npx too. " +
  "That adds about 1 to 1.5 seconds to each prompt and each read (a direct install adds under 0.4 s). Two choices:\n" +
  `    (a) recommended: run  npm i -g monomem@${version}  and then run  monomem setup  again; the hooks then run the installed copy.\n` +
  "    (b) keep npx and accept the delay on every prompt and read (the background hooks are not affected).\n" +
  "  I do not install anything for you.";

const CLIENT_LABEL: Record<string, string> = { "claude-code": "Claude Code", "claude-desktop": "Claude Desktop", cursor: "Cursor", codex: "Codex", gemini: "Gemini CLI", muse: "Muse", vscode: "VS Code", zed: "Zed", ...Object.fromEntries(EXTRA_TARGETS.map((t) => [t.id, t.label])) };

/** "Claude Code and Cursor": the apps whose files setup is about to change (a running app can rewrite its own file). */
export function closeList(ids: string[]): string {
  const names = [...new Set(ids)].map((i) => CLIENT_LABEL[i]).filter((n): n is string => !!n);
  if (!names.length) return "the assistants you are connecting";
  return names.length === 1 ? names[0] : names.slice(0, -1).join(", ") + " and " + names[names.length - 1];
}

export function buildServerEntry(e: SetupEnv, opts: Pick<SetupOptions, "command">, env?: Record<string, string>, withType = false): ServerEntry {
  const useNpx = opts.command === "npx" || (opts.command === "auto" && runningFromNpxCache(e.cliPath));
  let entry: ServerEntry;
  if (useNpx) {
    // Pinned to this version on purpose: a database upgrade is one-way, so it must be a choice, not a side effect of npx.
    const pkg = `monomem@${e.version}`;
    // On native Windows, npx is a .cmd script, so a config usually needs it wrapped as `cmd /c npx`. This is commonly needed;
    // the Claude Code MCP docs do not state it (checked), so it is not confirmed there. Verify with `/mcp` after setup.
    entry = e.platform === "win32" ? { command: "cmd", args: ["/c", "npx", "-y", pkg, "mcp"] } : { command: "npx", args: ["-y", pkg, "mcp"] };
  } else {
    // Absolute node + absolute cli.js (the executable alone in the single-exe build): nothing depends on PATH, same on every OS.
    entry = selfCommand(["mcp"], selfOf(e));
  }
  if (withType) entry = { type: "stdio", ...entry };
  if (env && Object.keys(env).length) entry.env = env;
  return entry;
}

/** self.ts facts for this setup environment (injected paths, so tests never depend on the running process). */
export function selfOf(e: SetupEnv, cliPath = e.cliPath): SelfFacts {
  return { mode: e.mode ?? "npm", execPath: e.execPath, cliPath, platform: e.platform };
}

/** ` --db "<path>"` for a hook command line, or "". */
const dbArg = (e: SetupEnv, dbPath?: string): string => (dbPath ? ` --db ${quoteShellArg(dbPath, e.platform)}` : "");

/** The command a hook runs (a shell runs it, so: bare `node` in the npm install, forward slashes, quoted path; selfShellLine). */
export function buildHookCommand(e: SetupEnv, opts: Pick<SetupOptions, "command">, dbPath?: string): string {
  const useNpx = opts.command === "npx" || (opts.command === "auto" && runningFromNpxCache(e.cliPath));
  const db = dbArg(e, dbPath);
  const cli = useNpx && opts.command === "auto" && e.globalCliPath ? e.globalCliPath : null;
  if (useNpx && !cli) return `npx -y monomem@${e.version} recall --budget-ms 800${db}`;
  return selfShellLine(`recall --budget-ms 800${db}`, selfOf(e, cli ?? e.cliPath));
}

/** Apps whose config accepts a web (HTTP) MCP server with headers: Claude Code and VS Code (type "http"), Cursor (url + headers). */
export const HTTP_CAPABLE: readonly string[] = ["claude-code", "vscode", "cursor", "project"];

export type EntryKind = "monomem" | "legacy" | "other";

export function classifyEntry(name: string, entry: unknown): EntryKind {
  if (name === "monomem") return "monomem";
  const o = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
  const args = Array.isArray(o.args) ? o.args.map(String) : [];
  const line = [typeof o.command === "string" ? o.command : "", ...args].join(" ").toLowerCase().replace(/\\/g, "/");
  const envKeys = o.env && typeof o.env === "object" ? Object.keys(o.env as object) : [];
  const legacy = name === "claude-bridge" || /claude-bridge/.test(line) || envKeys.some((k) => k.startsWith("CLAUDE_BRIDGE_"));
  // The package's previous name: an `onememory` entry is renamed to `monomem` (data kept), not left beside a second one.
  if (legacy || name === "onememory" || /onememory/.test(line)) return "legacy";
  if (/monomem/.test(line)) return "monomem";
  return "other";
}

/** Where the old install keeps its data when the entry names no database: <install>/data/state.db. */
function dbBesideInstall(entry: Record<string, unknown>): string | null {
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  for (const a of args) {
    const m = /^(.*)[\\/]dist[\\/]src[\\/][^\\/]+\.js$/.exec(a);
    if (m) {
      const sep = a.includes("\\") ? "\\" : "/";
      return `${m[1]}${sep}data${sep}state.db`;
    }
  }
  return null;
}

/** Turn an old claude-bridge entry into the Monomem entry that keeps its data. */
export function migrateEntry(e: SetupEnv, opts: Pick<SetupOptions, "command">, old: Record<string, unknown>, withType: boolean): { entry: ServerEntry; db: string | null; notes: string[] } {
  const notes: string[] = [];
  const env: Record<string, string> = {};
  const oldEnv = old.env && typeof old.env === "object" ? (old.env as Record<string, unknown>) : {};
  // A name already in the new style wins over its old-style twin, exactly as at run time (legacy-env.ts).
  // Old names, newest first (ONEMEMORY_* wins over CLAUDE_BRIDGE_*), as legacy-env.ts reads them.
  const oldPrefixes = ["ONEMEMORY_", "CLAUDE_BRIDGE_"];
  for (const [k, v] of Object.entries(oldEnv)) if (typeof v === "string" && !oldPrefixes.some((p) => k.startsWith(p))) env[k] = v;
  for (const p of oldPrefixes) {
    for (const [k, v] of Object.entries(oldEnv)) {
      if (typeof v !== "string" || !k.startsWith(p) || k.length === p.length) continue;
      const nk = "MONOMEM_" + k.slice(p.length);
      if (!(nk in env)) env[nk] = v;
    }
  }
  // An entry that names a data folder (MONOMEM_HOME, or ONEMEMORY_HOME mapped above) keeps its data there.
  let db = env.MONOMEM_DB_PATH ?? (env.MONOMEM_HOME?.trim() ? join(dataHome({ ...e, env: { MONOMEM_HOME: env.MONOMEM_HOME } }), "state.db") : null);
  if (!db) {
    const guess = dbBesideInstall(old);
    if (guess && existsSync(guess)) {
      env.MONOMEM_DB_PATH = guess;
      db = guess;
      notes.push(`the old entry named no database; found one at ${guess} and pointed the new entry at it`);
    } else {
      notes.push(`the old entry named no database and none was found next to it: the new entry will use ${runtimeHome(e)}${e.env.MONOMEM_HOME?.trim() ? " (MONOMEM_HOME)" : homeDataDir(e.home).why === "legacy-home" ? " (where your OneMemory notes are)" : " (the standard location)"}`);
    }
  }
  const entry = buildServerEntry(e, opts, env, withType);
  // Keep any extra setting the old entry had (a timeout, "disabled") rather than silently dropping it.
  for (const [k, v] of Object.entries(old)) if (!["command", "args", "env", "type"].includes(k)) entry[k] = v;
  return { entry, db, notes };
}

/** What planning one app shares with the next: the databases in play, and how to count a database's notes (read-only). */
export interface SharedPlan {
  dbs: Set<string>;
  dupOld?: number;
  noteCount?: (db: string) => number;
}

type Found = ReturnType<typeof findServers>[number];
/** The old claude-bridge entry (by name, command line or a CLAUDE_BRIDGE_* setting). */
const isBridge = (name: string, entry: Record<string, unknown>): boolean =>
  name === "claude-bridge" || /claude-bridge/i.test(JSON.stringify([entry.command, entry.args])) || Object.keys((entry.env as object) ?? {}).some((k) => k.startsWith("CLAUDE_BRIDGE_"));

/**
 * The old entries (claude-bridge, onememory) and any "monomem" in one place, sorted out before planning:
 *  - a claude-bridge entry with its own database, when anything else is there too, is never made the main store and
 *    never removed: it stays exactly as it is (`aside`, with how to import its notes);
 *  - several other old entries with no "monomem": the one whose database has notes is migrated, the rest removed (`drop`);
 *  - an old entry with notes beside an EMPTY "monomem" on another database: that "monomem" is replaced by the old one
 *    (`replace`; only after a yes, see planFile), so the notes stay reachable;
 *  - two DIFFERENT databases that both have notes: this app is not changed (`skip`, or `conflict` beside "monomem")
 *    with the commands that merge them; other apps still go ahead.
 */
function pickLegacyKeepers(
  e: SetupEnv,
  opts: SetupOptions,
  base: string,
  servers: Found[],
  withType: boolean,
  target: ClientTarget,
  noteCount: (db: string) => number
): { drop: Map<Found, string>; aside: Map<Found, string>; replace: Map<Found, { old: Found; line: string; ask: string }>; skip?: string; conflict?: string } {
  const drop = new Map<Found, string>();
  const aside = new Map<Found, string>();
  const replace = new Map<Found, { old: Found; line: string; ask: string }>();
  const at = (s: { path: string[] }): string => s.path.join("\u0000");
  const dbOf = (entry: Record<string, unknown>): string => resolve(opts.db ?? migrateEntry(e, opts, entry, withType).db ?? join(opts.home ?? runtimeHome(e), "state.db"));
  // The larger store stays the main data; the smaller one is imported into it (fewer notes moved, less to go wrong).
  type Side = { db: string; notes: number; name: string };
  const merge = (a: Side, b: Side): string => {
    const [big, small] = a.notes >= b.notes ? [a, b] : [b, a];
    return `To keep both sets, keep the larger store as your main data: ${big.db} ("${big.name}", ${big.notes} notes), and import the smaller one into it: ${small.db} ("${small.name}", ${small.notes} notes). Copy ${small.db} first, then  monomem export --format json --out other.json  with MONOMEM_DB_PATH=<the copy>, then  monomem import --file other.json  with MONOMEM_DB_PATH=${big.db}; then delete the "${small.name}" entry from ${target.file} and run monomem setup again`;
  };
  const groups = new Map<string, Array<{ s: Found; db: string; notes: number; bridgeDb: boolean }>>();
  for (const s of servers) {
    const entry = safeParseEntry(base, s);
    if (!entry || classifyEntry(s.name, stdView(entry)) !== "legacy") continue;
    // A claude-bridge entry with its own database is judged (and named in the hint) by THAT database, never by --db.
    const own = isBridge(s.name, entry) ? migrateEntry(e, opts, entry, withType).db : null;
    const db = own !== null ? resolve(own) : dbOf(entry);
    const list = groups.get(at(s)) ?? [];
    list.push({ s, db, notes: noteCount(db), bridgeDb: own !== null });
    groups.set(at(s), list);
  }
  for (const all of groups.values()) {
    const where = all[0].s.path[0] !== "projects" ? "" : ` (project ${all[0].s.path[1]})`;
    const mono = servers.find((x) => x.name === "monomem" && at(x) === at(all[0].s));
    const others = all.filter((x) => !x.bridgeDb);
    for (const x of all) {
      if (!x.bridgeDb || (!mono && others.length === 0)) continue;
      aside.set(
        x.s,
        `${target.label}: the old "${x.s.name}" entry${where} has its own database (${x.db}, ${x.notes} notes), so I left it exactly as it is (not made your main store, not removed). To bring its notes into Monomem: copy that file first (Monomem upgrades a database it opens, and claude-bridge cannot read it after), then run  monomem export --format json --out bridge.json  with MONOMEM_DB_PATH=<the copy>, then  monomem import --file bridge.json`
      );
    }
    if (mono) {
      const mEntry = safeParseEntry(base, mono);
      if (!mEntry) continue;
      const mDb = dbOf(mEntry);
      const mNotes = noteCount(mDb);
      const full = [...new Map(others.filter((x) => x.notes > 0 && x.db !== mDb).map((x) => [x.db, x] as const)).values()];
      if (!full.length) continue; // same data, or the old one is empty: the usual "remove the old entry" (asked first)
      const x = full[0];
      if (mNotes > 0 || full.length > 1) {
        return { drop, aside, replace, conflict: `${target.label}: "monomem" (${mDb}, ${mNotes} notes) and "${x.s.name}" (${x.db}, ${x.notes} notes)${where} both hold notes, so I did not change ${target.file}. ${merge({ db: x.db, notes: x.notes, name: x.s.name }, { db: mDb, notes: mNotes, name: mono.name })}` };
      }
      replace.set(x.s, {
        old: mono,
        line: `keep your notes: the "monomem" entry${where} uses ${mDb} (0 notes) and "${x.s.name}" uses ${x.db} (${x.notes} notes), so the empty "monomem" entry is removed and "${x.s.name}" becomes "monomem" with its data`,
        ask: `${target.label}: "monomem"${where} uses ${mDb} (0 notes) but "${x.s.name}" uses ${x.db} (${x.notes} notes). Run setup at a terminal: it shows the change that keeps the notes (the empty "monomem" entry goes, "${x.s.name}" becomes "monomem") and asks first`,
      });
      continue;
    }
    const list = others;
    if (list.length < 2) continue;
    const withNotes = [...new Set(list.filter((x) => x.notes > 0).map((x) => x.db))];
    if (withNotes.length > 1) {
      const names = list.map((x) => `"${x.s.name}" (${x.db}, ${x.notes} notes)`).join(" and ");
      return { drop, aside, replace, skip: `${target.label}: ${names} both hold notes, so I did not change ${target.file}. ${merge(...withNotes.slice(0, 2).map((db) => { const x = list.find((y) => y.db === db)!; return { db, notes: x.notes, name: x.s.name }; }) as [Side, Side])}` };
    }
    const keep = list.find((x) => x.notes > 0) ?? list.find((x) => x.s.name === "claude-bridge") ?? list[0];
    for (const x of list) {
      if (x === keep) continue;
      drop.set(x.s, `"${keep.s.name}" becomes "monomem" and keeps its data (${keep.db}); this entry's database ${x.db === keep.db ? "is the same one" : `(${x.db}, ${x.notes} notes) is left on disk, unused`}`);
    }
  }
  return { drop, aside, replace };
}


// ---- planning ----------------------------------------------------------------------------------------------------------

export interface FileChange {
  client: ClientId;
  label: string;
  file: string;
  /** Text as read when planned (null: the file does not exist yet). */
  before: string | null;
  ops: Op[];
  /** One line each, plain language. */
  lines: string[];
  /** Ops that put things back (recorded for --undo). */
  inverse: Op[];
  /** Allow replacing an existing 0-byte file (--force-empty). */
  allowEmpty?: boolean;
  /** Codex's config.toml: ops are TOML table edits (toml-table.ts), not JSON. */
  format?: "toml";
}

/** applyOps / opsAreApplied for either file format. */
const applyFor = (text: string, ops: readonly Op[], format?: "toml"): string => (format === "toml" ? applyTomlOps(text, ops) : applyOps(text, ops));
const appliedFor = (text: string, ops: readonly Op[], format?: "toml"): boolean => (format === "toml" ? tomlOpsApplied(text, ops) : opsAreApplied(text, ops));

export interface SetupPlan {
  nodeOk: boolean;
  found: ClientTarget[];
  changes: FileChange[];
  /** Databases to open (each distinct). */
  dbs: string[];
  warnings: string[];
  /** Entries that are already fine. */
  already: string[];
  conflicts: string[];
}

// Which Node can actually run Monomem. Two separate capabilities are needed,
// and they arrived at different times, so a single ">= x.y" rule is wrong:
//
//   1. `node:sqlite` importable with no flag -- notes are stored through it
//      (src/config.ts imports it at the top level, so a miss is a load-time crash)
//   2. SQLite built WITH FTS5 -- every search goes through an FTS5 table, so a
//      miss is `ERR_SQLITE_ERROR: no such module: fts5` on the first query
//
// Measured on official nodejs.org builds, not inferred from release notes:
//
//   22.5.0 - 22.12.x   node:sqlite behind --experimental-sqlite  -> refuse
//   22.13.0 - 22.15.x  node:sqlite unflagged, but NO FTS5        -> refuse
//   22.16.0+           both                                       -> ACCEPT
//   23.x (all of it)   no FTS5 even in 23.11.1, the last release -> refuse
//   24.0.0+            both                                       -> ACCEPT
//
// The whole Node 23 line is unusable, which is why this cannot be a simple
// "newer is fine" comparison: 23 is newer than 22.16 and still broken. 23 was
// never an LTS line and is end-of-life, so excluding it costs nothing.
//
// History of this gate getting it wrong: it demanded 24 (locking out all of
// LTS 22), then 2.1.1 said 22.5.0 (load-time crash on 22.5-22.12), then 22.13.0
// (FTS5 crash on 22.13-22.15, caught only once CI pinned the floor and ran it).
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 16;
const BROKEN_MAJOR = 23; // no FTS5 anywhere in the line
export const MIN_NODE_TEXT = `${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0`;

/**
 * Ask this Node whether its SQLite actually has FTS5, instead of inferring it
 * from a version number.
 *
 * nodeIsOk() is a version heuristic built from the official nodejs.org builds,
 * and it is right for those. It cannot be right for a distro or custom build
 * that compiled SQLite with different flags at any version. Every Monomem
 * search goes through an FTS5 table, so "no such module: fts5" is fatal, and a
 * capability probe costs one in-memory statement.
 */
export function sqliteHasFts5(): boolean {
  try {
    // Loaded lazily through createRequire: this package is ESM, so a bare
    // `require` is not defined (that bug made the probe return false on a Node
    // that does have FTS5). Lazy, not a static import, so a Node without
    // node:sqlite reports false here instead of dying at module load.
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE VIRTUAL TABLE __fts5_probe USING fts5(x)");
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

export function nodeIsOk(v: string): boolean {
  const m = /^v?(\d+)\.(\d+)\./.exec(v.trim());
  if (!m) return false; // unparseable: refuse rather than assume it is new enough
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major === BROKEN_MAJOR) return false; // 23.x ships SQLite without FTS5
  if (major > MIN_NODE_MAJOR) return true;
  if (major < MIN_NODE_MAJOR) return false;
  return minor >= MIN_NODE_MINOR;
}

export function readTextFile(file: string): string | null {
  try {
    const buf = readFileSync(file);
    const text = buf.toString("utf8");
    if (Buffer.from(text, "utf8").compare(buf) !== 0) throw new JsonEditError(`${file} is not valid UTF-8 text; fix it first`);
    return text;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function safeParseEntry(text: string, node: { start: number; end: number }): Record<string, unknown> | null {
  const slice = text.slice(node.start, node.end);
  let v: unknown;
  try {
    v = JSON.parse(slice);
  } catch {
    try {
      v = parseJsonc(slice); // comments or trailing commas inside the entry
    } catch {
      return null;
    }
  }
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

interface FoundServer {
  path: string[]; // path to the mcpServers object
  name: string;
  start: number;
  end: number;
}

function findServers(text: string, includeProjects: boolean, key: string | readonly string[] = "mcpServers"): FoundServer[] {
  const doc = parseDoc(text);
  const res: FoundServer[] = [];
  const add = (path: string[]): void => {
    const node = getPath(doc, path);
    if (!node || node.kind !== "object") return;
    for (const m of node.members!) res.push({ path, name: m.key, start: m.value.start, end: m.value.end });
  };
  add(typeof key === "string" ? [key] : [...key]);
  if (includeProjects) {
    const projects = getPath(doc, ["projects"]);
    if (projects && projects.kind === "object") for (const p of projects.members!) add(["projects", p.key, "mcpServers"]);
  }
  return res;
}

/**
 * The object that holds the servers in each app's file. VS Code: "servers"; Zed: "context_servers"; Muse documents
 * "mcp_servers" (Meta's docs) but "mcpServers" is also seen and accepted as a legacy spelling, so an existing
 * "mcpServers" is kept rather than adding a second block.
 */
function serversKey(id: ClientId, text: string): string | readonly string[] {
  const extra = extraTarget(id);
  if (extra) return typeof extra.key === "function" ? extra.key(text) : extra.key;
  if (id === "vscode") return "servers";
  if (id === "zed") return "context_servers";
  if (id === "muse") return text.trim() && !getPath(parseDoc(text), ["mcp_servers"]) && getPath(parseDoc(text), ["mcpServers"]) ? "mcpServers" : "mcp_servers";
  return "mcpServers";
}

/**
 * The app name setup writes as MONOMEM_CLIENT (written_by "stdio:<app>"): the client id, except a folder's .mcp.json,
 * which is Claude Code's project-scoped file. Self-declared by the config file, not a verified identity.
 */
const appLabel = (id: ClientId): string => (id === "project" ? "claude-code" : id);

/** The data location this setup run pins into each entry (MONOMEM_HOME / MONOMEM_DB_PATH), if any. */
function pinFor(opts: SetupOptions): Record<string, string> {
  return { ...(opts.home ? { MONOMEM_HOME: opts.home } : {}), ...(opts.db ? { MONOMEM_DB_PATH: opts.db } : {}) };
}
const pinText = (pin: Record<string, string>): string => Object.entries(pin).map(([k, v]) => `${k}=${v}`).join(", ");

/** An existing entry against the pin: "none" (nothing to pin), "ok" (same place), "missing" (entry names no place), "differs". */
export function pinMismatch(e: Pick<SetupEnv, "home" | "platform">, pin: Record<string, string>, read: (k: string) => string | undefined): "none" | "ok" | "missing" | "differs" {
  if (!Object.keys(pin).length) return "none";
  const has = ["MONOMEM_HOME", "MONOMEM_DB_PATH"].filter((k) => read(k) !== undefined);
  if (!has.length) return "missing";
  // "~/x" and "C:\Users\Me\x" vs "c:\users\me\x" are the same folder (Windows paths ignore case).
  const norm = (p: string): string => {
    const t = p.trim();
    const r = resolve(t === "~" || t.startsWith("~/") || t.startsWith("~\\") ? join(e.home, t.slice(1)) : t);
    return e.platform === "win32" ? r.toLowerCase() : r;
  };
  for (const k of has) if (pin[k] === undefined || norm(String(read(k))) !== norm(pin[k])) return "differs";
  return "ok";
}

const PINNED_VERSION = /monomem@(\d+\.\d+\.\d+)/i;

/**
 * Why an app's Monomem entry would not start this version, else null: an absolute command or a .js argument (cli.js) that
 * no longer exists (stale: the install moved or was removed), or an npx pin to another version (outdated).
 */
export function entryProblem(entry: Record<string, unknown>, version: string, exists: (p: string) => boolean = existsSync, self?: OtherCopyEnv): string | null {
  const cmd = typeof entry.command === "string" ? entry.command : "";
  const args = Array.isArray(entry.args) ? entry.args.map(String) : [];
  const absolute = (p: string): boolean => /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(p);
  for (const p of [cmd, ...args.filter((a) => /\.js$/i.test(a))]) {
    if (p && absolute(p) && !exists(p)) return `points at ${p}, which no longer exists`;
  }
  return (self ? otherCopyProblem(self, [cmd, ...args]) : null) ?? pinProblem([cmd, ...args].join(" "), version);
}

export type OtherCopyEnv = Pick<SetupEnv, "mode" | "cliPath" | "platform" | "env" | "home">;
const CLI_JS = /[\\/]dist[\\/]src[\\/]cli\.js$/i;

/**
 * The standalone download only: a launch that runs another Monomem copy (an npm install's cli.js, or npx) instead of this
 * download, so the app still needs Node.js and that copy; removing them later would leave it with no memory. Else null.
 */
export function otherCopyProblem(e: OtherCopyEnv, words: string[]): string | null {
  if (e.mode !== "bundle") return null;
  const cli = words.find((w) => CLI_JS.test(w));
  if (cli) {
    const ours = [e.cliPath, join(installDir(e), "dist", "src", "cli.js")];
    return ours.some((o) => samePath(o, cli, e.platform)) ? null : `runs another Monomem copy (${cli}), not this download, so it still needs Node.js and that copy`;
  }
  return words.some((w) => /^monomem@/i.test(w)) ? "runs Monomem through npx, not this download, so it still needs Node.js" : null;
}

/** The cli.js path in a hook command line (quoted or not), else null. */
function hookCliPath(command: string): string | null {
  const m = /"([^"]*[\\/]dist[\\/]src[\\/]cli\.js)"|(\S*[\\/]dist[\\/]src[\\/]cli\.js)(?=\s)/i.exec(command);
  return m ? (m[1] ?? m[2]) : null;
}

/** "launches monomem X, this is Y" when the text pins another version with npx (monomem@X.Y.Z), else null. */
export function pinProblem(text: string, version: string): string | null {
  const m = PINNED_VERSION.exec(text);
  return m && m[1] !== version ? `launches monomem ${m[1]}, this is ${version}` : null;
}

/** entryProblem for Codex's [mcp_servers.monomem] TOML table text. */
function tomlEntryProblem(ours: string, version: string, self?: OtherCopyEnv): string | null {
  const command = /\bcommand\s*=\s*["']([^"']*)["']/.exec(ours)?.[1] ?? "";
  return entryProblem({ command, args: [...ours.matchAll(/["']([^"']+\.js)["']/gi)].map((m) => m[1]) }, version, existsSync, self) ?? pinProblem(ours, version);
}

/**
 * doctor / health: every detected app whose Monomem entry is stale or outdated (entryProblem), and every hook file whose
 * Monomem hook command pins another version. One line each: "<app>: <reason>".
 */
/** `monomem doctor`: the apps found on this machine, and which of them have a Monomem entry (any app config setup writes). */
export function connectedApps(e: SetupEnv): { found: string[]; connected: string[] } {
  const found = new Set<string>();
  const connected = new Set<string>();
  for (const c of detectClients(e)) {
    if (!c.present) continue;
    found.add(c.label);
    const text = c.exists ? readTextFile(c.file) : null;
    if (!text) continue;
    if (c.id === "codex") {
      if (findTable(text, ["mcp_servers", "monomem"])) connected.add(c.label);
      continue;
    }
    try {
      if (findServers(text, c.id === "claude-code", serversKey(c.id, text)).some((s) => classifyEntry(s.name, stdView(safeParseEntry(text, s) ?? {})) === "monomem")) connected.add(c.label);
    } catch {
      /* a config that cannot be read: not connected as far as doctor can tell */
    }
  }
  return { found: [...found], connected: [...connected] };
}

export function appEntryProblems(e: SetupEnv): string[] {
  const out: string[] = [];
  for (const c of detectClients(e)) {
    const text = c.exists ? readTextFile(c.file) : null;
    if (!text) continue;
    if (c.id === "codex") {
      const table = findTable(text, ["mcp_servers", "monomem"]);
      const ours = table ? text.slice(table.start, table.end) : "";
      const r = ours ? tomlEntryProblem(ours, e.version, e) : null;
      if (r) out.push(`${c.label}: "monomem" ${r}`);
      continue;
    }
    let servers: FoundServer[] = [];
    try {
      servers = findServers(text, c.id === "claude-code", serversKey(c.id, text));
    } catch {
      continue;
    }
    for (const s of servers) {
      const raw = safeParseEntry(text, s);
      const entry = raw && stdView(raw);
      if (!entry || classifyEntry(s.name, entry) !== "monomem") continue;
      const r = entryProblem(entry, e.version, existsSync, e);
      if (r) out.push(`${c.label}: "${s.name}"${s.path[0] !== "projects" ? "" : ` (project ${s.path[1]})`} ${r}`);
    }
  }
  for (const h of hookHosts(e)) {
    const text = readTextFile(h.file);
    if (!text) continue;
    const r = pinProblem([...text.matchAll(/"command"\s*:\s*"([^"]*monomem@[^"]*)"/gi)].map((m) => m[1]).join(" "), e.version);
    if (r) out.push(`${h.label}: a Monomem hook ${r}`);
    const other = otherCopyHooks(e, text, h)[0];
    if (other) out.push(`${h.label}: a Monomem hook ${other.problem}`);
  }
  return out;
}

/** `KEY = "..."` (basic string, JSON-style escapes) or `KEY = '...'` (literal) in TOML text: the value, else undefined. */
function tomlString(text: string, k: string): string | undefined {
  const m = new RegExp(`\\b${k}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'([^']*)')`).exec(text);
  if (!m) return undefined;
  if (m[2] !== undefined) return m[2];
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

/**
 * A Codex server table ([mcp_servers.x] plus its [mcp_servers.x.env], or an inline `env = { ... }`) as an entry: command,
 * args, env and other plain `key = "string" | number | bool` settings. Enough to migrate it; undo restores the exact
 * bytes from the backup.
 */
function readTomlEntry(block: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const env: Record<string, string> = {};
  const strings = (s: string): string[] => [...s.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => (m[2] !== undefined ? m[2] : (JSON.parse(`"${m[1]}"`) as string)));
  let inEnv = false;
  for (const raw of block.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[")) {
      inEnv = /\.\s*"?env"?\s*\]$/.test(line);
      continue;
    }
    const kv = /^"?([A-Za-z0-9_-]+)"?\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, k, v] = kv;
    if (inEnv) {
      const s = strings(v);
      if (s.length) env[k] = s[0];
    } else if (k === "args") out.args = strings(v.replace(/#.*$/, ""));
    else if (k === "env") {
      for (const m of v.matchAll(/"?([A-Za-z0-9_]+)"?\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g)) env[m[1]] = strings(m[2])[0];
    } else if (/^["']/.test(v)) out[k] = strings(v)[0];
    else if (/^(true|false)\b/.test(v)) out[k] = v.startsWith("true");
    else if (/^-?\d+(\.\d+)?\b/.test(v)) out[k] = Number(/^-?\d+(\.\d+)?/.exec(v)![0]);
  }
  if (Object.keys(env).length) out.env = env;
  return out;
}

/** The plan line for adding env keys to an existing entry. */
function envLine(name: string, where: string, add: Record<string, string>, app: string): string {
  const parts: string[] = [];
  const { MONOMEM_CLIENT: client, ...rest } = add;
  if (client) parts.push(`label "${name}"${where} as ${app} (MONOMEM_CLIENT), so its writes are stamped "stdio:${app}"`);
  const pin = pinText(rest);
  if (pin) parts.push(`point "${name}"${where} at the data folder set in this shell (${pin}), so the app uses the same notes`);
  return parts.join("; ");
}

/** Codex CLI: one [mcp_servers.monomem] table in ~/.codex/config.toml (command/args/env), everything else untouched. */
function planToml(e: SetupEnv, opts: SetupOptions, target: ClientTarget, text: string | null, shared: SharedPlan): { change: FileChange | null; already: string[]; conflicts: string[]; warnings: string[] } {
  if (text !== null && hasServer(text, "monomem")) {
    const already = { change: null, already: [`${target.label}: "monomem" is already set up`], conflicts: [], warnings: [] };
    const table = findTable(text, ["mcp_servers", "monomem"]);
    const envTable = findTable(text, ["mcp_servers", "monomem", "env"]);
    const ours = (table ? text.slice(table.start, table.end) : "") + (envTable ? text.slice(envTable.start, envTable.end) : "");
    const want: Record<string, string> = /MONOMEM_CLIENT/.test(ours || text) ? {} : { MONOMEM_CLIENT: "codex" };
    const pin = pinFor(opts);
    const pinned = pinMismatch(e, pin, (k) => tomlString(ours, k));
    if (pinned === "differs") return { ...already, already: [], conflicts: [`${target.label}: "monomem" uses a different data folder than the one set in this shell (${pinText(pin)}). Make them the same in ${target.file}, or unset MONOMEM_HOME / MONOMEM_DB_PATH here, then run setup again`] };
    if (pinned === "missing") Object.assign(want, pin);
    const stale = tomlEntryProblem(ours, e.version, e);
    if (stale) {
      // TOML tables are not rewritten in place; say exactly what to do instead of calling a broken entry fine.
      return { ...already, already: [], warnings: [`${target.label}: "monomem" ${stale}. Delete the [mcp_servers.monomem] table (and its env table) from ${target.file}, then run monomem setup again`] };
    }
    if (!Object.keys(want).length) return already;
    // An entry from before per-app labels gets an [mcp_servers.monomem.env] table, but only when that cannot clash with
    // what is there: the entry is a table of its own and has no env yet (an inline `env = {...}` or an inline entry is
    // closed in TOML, so a second env would make the file invalid). Otherwise it keeps working, stamped plain "stdio".
    if (!table || /^\s*"?env"?\s*[.=]/m.test(text.slice(table.start, table.end)) || envTable) {
      return { ...already, warnings: [`${target.label}: add ${Object.entries(want).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(" and ")} to the env of [mcp_servers.monomem] by hand`] };
    }
    const at = ["mcp_servers", "monomem"];
    return {
      change: { client: target.id, label: target.label, file: target.file, before: text, ops: [{ op: "set", path: at, key: "env", value: want }], lines: [envLine("monomem", "", want, "codex")], inverse: [{ op: "remove", path: at, key: "env" }], allowEmpty: opts.forceEmpty, format: "toml" },
      already: [],
      conflicts: [],
      warnings: [],
    };
  }
  // The package's previous name: [mcp_servers.onememory] becomes [mcp_servers.monomem] with the same data, not a second server.
  const oldTable = text !== null ? findTable(text, ["mcp_servers", "onememory"]) : null;
  if (text !== null && hasServer(text, "onememory") && !oldTable) {
    return { change: null, already: [], conflicts: [], warnings: [`${target.label}: the old "onememory" server is written inline, so I did not change ${target.file}. Rewrite it as an [mcp_servers.onememory] table (or delete it), then run monomem setup again`] };
  }
  if (text !== null && oldTable) {
    const old = readTomlEntry(text.slice(oldTable.start, oldTable.end));
    const m = migrateEntry(e, opts, old, false);
    m.entry.env = { MONOMEM_CLIENT: target.id, ...(m.entry.env ?? {}), ...(opts.db ? { MONOMEM_DB_PATH: opts.db } : {}), ...(opts.home ? { MONOMEM_HOME: opts.home } : {}) };
    const dbToCheck = opts.db ?? m.db;
    if (dbToCheck) shared.dbs.add(dbToCheck);
    const where = m.db ? `your data stays where it is (${m.db})` : m.entry.env.MONOMEM_HOME ? `data folder ${m.entry.env.MONOMEM_HOME}` : `standard data location (${runtimeHome(e)})`;
    return {
      change: {
        client: target.id,
        label: target.label,
        file: target.file,
        before: text,
        ops: [{ op: "remove", path: ["mcp_servers"], key: "onememory" }, { op: "set", path: ["mcp_servers"], key: "monomem", value: m.entry }],
        lines: [`replace the old "onememory" server with "monomem"; ${where}`, ...m.notes.map((n) => "note: " + n)],
        inverse: [{ op: "remove", path: ["mcp_servers"], key: "monomem" }, { op: "set", path: ["mcp_servers"], key: "onememory", value: old }],
        allowEmpty: opts.forceEmpty,
        format: "toml",
      },
      already: [],
      conflicts: [],
      warnings: [],
    };
  }
  const entry = buildServerEntry(e, opts, { MONOMEM_CLIENT: target.id, ...(opts.db ? { MONOMEM_DB_PATH: opts.db } : {}), ...(opts.home ? { MONOMEM_HOME: opts.home } : {}), ...(opts.embeddings ? EMBEDDINGS_OFFER_ENV : {}) });
  if (opts.db) shared.dbs.add(opts.db);
  const ops: Op[] = [{ op: "set", path: ["mcp_servers"], key: "monomem", value: entry }];
  const lines = [`add the "monomem" memory server${opts.db ? ` (database ${opts.db})` : ""}`];
  return { change: { client: target.id, label: target.label, file: target.file, before: text, ops, lines, inverse: [{ op: "remove", path: ["mcp_servers"], key: "monomem" }], allowEmpty: opts.forceEmpty, format: "toml" }, already: [], conflicts: [], warnings: [] };
}

/** Is `file` inside a git work tree and NOT ignored by it? (No git, or not a repository: false.) */
function gitWouldCommit(cwd: string, file: string): boolean {
  const git = (args: string[]): number | null => spawnSync("git", args, { cwd, stdio: "ignore", timeout: 10_000, windowsHide: true }).status;
  if (git(["rev-parse", "--is-inside-work-tree"]) !== 0) return false;
  return git(["check-ignore", "-q", file]) !== 0;
}

export function planFile(e: SetupEnv, opts: SetupOptions, target: ClientTarget, shared: SharedPlan): { change: FileChange | null; already: string[]; conflicts: string[]; warnings: string[] } {
  // 1.5.0: a key in ./.mcp.json of a git repository that does not ignore it would be committed with the next `git add .`.
  if (target.id === "project" && opts.httpEntry && gitWouldCommit(e.cwd, target.file)) {
    return { change: null, already: [], conflicts: ["This folder is a git repository and .mcp.json is not ignored, so the key would be committed. Add .mcp.json to .gitignore, or connect without --project."], warnings: [] };
  }
  const text = readTextFile(target.file);
  if (text === "" && !opts.forceEmpty) return { change: null, already: [], conflicts: [EMPTY_FILE_MSG(target.file)], warnings: [] };
  if (target.id === "codex") {
    const r = planToml(e, opts, target, text, shared);
    if (text && hasServer(text, "monomem") && hasServer(text, "onememory")) r.warnings.push(`${target.label}: the old "onememory" server is still there beside "monomem". If both use the same notes, delete the [mcp_servers.onememory] table (and its env table) from ${target.file}`);
    return r;
  }
  const base = text ?? "";
  const key = serversKey(target.id, base);
  const already: string[] = [];
  const conflicts: string[] = [];
  const warnings: string[] = [];
  const lines: string[] = [];
  const ops: Op[] = [];
  const inverse: Op[] = [];
  const withType = target.id === "claude-code" || target.id === "project" || target.id === "vscode";
  const servers = base.trim() === "" ? [] : findServers(base, target.id === "claude-code", key);
  const top = servers.filter((s) => s.path[0] !== "projects");
  const hasOneTop = top.some((s) => classifyEntry(s.name, stdView(safeParseEntry(base, s) ?? {})) === "monomem");
  let migrated = 0;
  let labelled = 0;
  let replaced = 0;
  // Several old entries (claude-bridge, onememory) in one place would each become "monomem": keep one, drop the others.
  const multi = pickLegacyKeepers(e, opts, base, servers, withType, target, shared.noteCount ?? (() => 0));
  if (multi.skip) return { change: null, already, conflicts, warnings: [multi.skip] };
  if (multi.conflict) return { change: null, already, conflicts: [multi.conflict], warnings };
  const replacedMono = new Set([...multi.replace.values()].map((r) => r.old));
  for (const s of servers) {
    const entry = safeParseEntry(base, s);
    if (!entry) {
      warnings.push(
        /bridge/i.test(s.name)
          ? `${target.label}: the entry "${s.name}" looks like the old claude-bridge, but I could not read it, so I did NOT migrate it and left it alone. By hand: in the file, rename "${s.name}" to "monomem", set its "command" and "args" as shown in docs/live-claude-code.md, and rename its CLAUDE_BRIDGE_* settings to MONOMEM_* (same ending). Your data is not touched.`
          : `${target.label}: the entry "${s.name}" is in a form I do not understand; I left it alone`
      );
      continue;
    }
    const kind = classifyEntry(s.name, stdView(entry));
    const where = s.path[0] !== "projects" ? "" : ` (project ${s.path[1]})`;
    if (replacedMono.has(s)) continue; // an empty "monomem" that an old entry with notes replaces (below)
    if (kind === "monomem" && opts.httpEntry) {
      // Monomem's OWN entry (the one setup wrote, with no key) is replaced by the limited one. The change is shown, the file
      // is backed up like every other setup change, and `monomem setup --undo` puts the old entry back exactly.
      if (!HTTP_CAPABLE.includes(target.id)) {
        conflicts.push(`${target.label}: I cannot safely write a key-based connection into this app's config (its format is not verified). Use the paste-in block that  monomem connect ${target.id} --restricted --print  shows`);
        continue;
      }
      if ((entry as { url?: unknown }).url !== undefined || (entry as { headers?: unknown }).headers !== undefined) {
        conflicts.push(`${target.label}: "${s.name}"${where} already connects this app with its own key. To change its limit, take that connection out first: monomem keys list  (then monomem keys remove <name> and monomem setup --undo), and run connect again`);
        continue;
      }
      const limited = { ...(withType ? { type: "http" } : {}), url: opts.httpEntry.url, headers: opts.httpEntry.headers } as unknown as ServerEntry;
      ops.push({ op: "set", path: s.path, key: s.name, value: limited });
      inverse.unshift({ op: "set", path: s.path, key: s.name, value: entry });
      lines.push(`replace Monomem's own "${s.name}" entry${where}: it connected this app to ALL your notes with no key and no limit; the new entry uses its own key and limit`);
      replaced++;
      continue;
    }
    const shaped = extraTarget(target.id);
    if (kind === "monomem" && shaped && shaped.shape !== "std" && shaped.shape !== "copilot") {
      // OpenCode / Kilo write the command as one array: read it back as command + args, rewrite only a stale entry.
      const std = stdView(entry);
      const problem = typeof std.command === "string" && std.command ? entryProblem(std, e.version, existsSync, e) : "names no program to start";
      if (!problem) {
        already.push(`${target.label}: "${s.name}" is already set up`);
        continue;
      }
      const env = std.env && typeof std.env === "object" ? (std.env as Record<string, string>) : {};
      ops.push({ op: "set", path: s.path, key: s.name, value: { ...entry, ...shapeEntry(shaped.shape, buildServerEntry(e, opts, env)) } });
      inverse.unshift({ op: "set", path: s.path, key: s.name, value: entry });
      lines.push(`rewrite "${s.name}": it ${problem}`);
      labelled++;
      continue;
    }
    if (kind === "monomem") {
      const env = entry.env && typeof entry.env === "object" && !Array.isArray(entry.env) ? (entry.env as Record<string, unknown>) : null;
      // A folder's .mcp.json is only edited when asked (--project), the same as adding one.
      // Only a stdio entry (a command) is labelled: MONOMEM_CLIENT means nothing to an HTTP entry (url).
      if (typeof entry.command !== "string" || (target.id === "project" && !opts.project)) {
        already.push(`${target.label}: "${s.name}"${where} is already set up`);
        continue;
      }
      // An entry from before per-app labels: name the app, so its writes are stamped stdio:<app> instead of plain stdio.
      const add: Record<string, string> = env && "MONOMEM_CLIENT" in env ? {} : { MONOMEM_CLIENT: appLabel(target.id) };
      // MONOMEM_HOME / MONOMEM_DB_PATH set in this shell: an entry that names no data folder would use ~/.monomem instead.
      const pin = pinFor(opts);
      const pinned = pinMismatch(e, pin, (k) => (env && typeof env[k] === "string" ? (env[k] as string) : undefined));
      if (pinned === "differs") {
        conflicts.push(`${target.label}: "${s.name}"${where} uses a different data folder than the one set in this shell (${pinText(pin)}). Make them the same in ${target.file}, or unset MONOMEM_HOME / MONOMEM_DB_PATH here, then run setup again`);
        continue;
      }
      if (pinned === "missing") Object.assign(add, pin);
      // An entry that would not start this version (its cli.js is gone, or npx pins another version) is rewritten: same
      // name, same env and extra settings, this version's launch command.
      const problem = entryProblem(entry, e.version, existsSync, e);
      const fresh: ServerEntry = { ...entry, ...buildServerEntry(e, opts, { ...((env as Record<string, string> | null) ?? {}), ...add }, withType && "type" in entry) };
      // Only when rewriting changes something: an entry that already is what setup writes now stays (no rewrite loop).
      if (problem && JSON.stringify(fresh) !== JSON.stringify(entry)) {
        ops.push({ op: "set", path: s.path, key: s.name, value: fresh });
        inverse.unshift({ op: "set", path: s.path, key: s.name, value: entry });
        lines.push(`rewrite "${s.name}"${where}: it ${problem}`);
        labelled++;
        continue;
      }
      if (!Object.keys(add).length) {
        already.push(`${target.label}: "${s.name}"${where} is already set up`);
        continue;
      }
      if (env) {
        for (const [k, v] of Object.entries(add)) {
          ops.push({ op: "set", path: [...s.path, s.name, "env"], key: k, value: v });
          inverse.unshift({ op: "remove", path: [...s.path, s.name, "env"], key: k });
        }
      } else {
        ops.push({ op: "set", path: [...s.path, s.name], key: "env", value: add });
        inverse.unshift({ op: "remove", path: [...s.path, s.name], key: "env" });
      }
      lines.push(envLine(s.name, where, add, appLabel(target.id)));
      labelled++;
      continue;
    }
    if (kind !== "legacy") continue;
    const asideHint = multi.aside.get(s);
    if (asideHint) {
      warnings.push(asideHint);
      continue;
    }
    const swap = multi.replace.get(s);
    if (swap && !opts.removeOld) {
      shared.dupOld = (shared.dupOld ?? 0) + 1;
      conflicts.push(swap.ask);
      continue;
    }
    const dropped = multi.drop.get(s);
    if (dropped) {
      ops.push({ op: "remove", path: s.path, key: s.name });
      inverse.unshift({ op: "set", path: s.path, key: s.name, value: entry });
      lines.push(`remove the old "${s.name}" entry${where}: ${dropped}`);
      continue;
    }
    // An existing "monomem" next to the old one: do not merge two things by guesswork.
    const sibling = !swap && servers.some((x) => x.name === "monomem" && x.path.join("\u0000") === s.path.join("\u0000"));
    if (sibling && opts.removeOld) {
      ops.push({ op: "remove", path: s.path, key: s.name });
      inverse.unshift({ op: "set", path: s.path, key: s.name, value: entry });
      lines.push(`remove the old "${s.name}" entry${where}; the "monomem" entry beside it stays and your data is not touched`);
      continue;
    }
    if (sibling) {
      shared.dupOld = (shared.dupOld ?? 0) + 1;
      conflicts.push(`${target.label}: both "${s.name}" and "monomem" exist${where}; remove the one you do not want, then run setup again (run it at a terminal and it offers to remove the old one)`);
      continue;
    }
    const m = migrateEntry(e, opts, entry, withType);
    m.entry.env = { MONOMEM_CLIENT: appLabel(target.id), ...(m.entry.env ?? {}), ...(opts.db ? { MONOMEM_DB_PATH: opts.db } : {}), ...(opts.home ? { MONOMEM_HOME: opts.home } : {}) };
    if (swap) {
      // The empty "monomem" entry takes the old one's settings in place (set, not remove + rename, so a re-check of the
      // written file can tell the edit is there); the old entry goes.
      ops.push({ op: "set", path: s.path, key: "monomem", value: m.entry }, { op: "remove", path: s.path, key: s.name });
      inverse.unshift({ op: "set", path: s.path, key: "monomem", value: safeParseEntry(base, swap.old) }, { op: "set", path: s.path, key: s.name, value: entry });
      lines.push(swap.line);
    } else {
      ops.push({ op: "rename", path: s.path, key: s.name, newKey: "monomem", value: m.entry });
      inverse.unshift({ op: "rename", path: s.path, key: "monomem", newKey: s.name, value: entry });
    }
    lines.push(`replace the old "${s.name}" entry${where} with "monomem"; ${m.db ? `your data stays where it is (${m.db})` : opts.home ? `data folder ${opts.home}` : e.env.MONOMEM_HOME?.trim() ? `data folder ${dataHome(e)} (MONOMEM_HOME)` : `standard data location (${runtimeHome(e)})`}. The old install folder is not touched`);
    lines.push(...m.notes.map((n) => "note: " + n));
    const dbToCheck = opts.db ?? m.db;
    if (dbToCheck) shared.dbs.add(dbToCheck);
    migrated++;
  }
  if (migrated === 0 && labelled === 0 && replaced === 0 && !hasOneTop && (target.id !== "project" || opts.project) && !already.length) {
    // MONOMEM_CLIENT names the app for written_by ("stdio:<app>"): a label the config declares, not a verified identity.
    const env: Record<string, string> = { MONOMEM_CLIENT: appLabel(target.id) };
    if (opts.db) env.MONOMEM_DB_PATH = opts.db;
    if (opts.home) env.MONOMEM_HOME = opts.home;
    if (opts.embeddings) Object.assign(env, EMBEDDINGS_OFFER_ENV);
    let entry: ServerEntry;
    if (opts.httpEntry) {
      // Only apps whose web-connection format is documented are written here; the others get a paste-in snippet from `connect`.
      if (!HTTP_CAPABLE.includes(target.id)) {
        conflicts.push(`${target.label}: I cannot safely write a key-based connection into this app's config (its format is not verified). Use the paste-in block that  monomem connect ${target.id} --restricted --print  shows`);
        return { change: null, already, conflicts, warnings };
      }
      entry = { ...(withType ? { type: "http" } : {}), url: opts.httpEntry.url, headers: opts.httpEntry.headers } as unknown as ServerEntry;
    } else {
      entry = buildServerEntry(e, opts, env, withType);
    }
    // Muse: "optional" so a server that fails to start is skipped with a warning instead of aborting the whole run.
    if (target.id === "muse") entry = { transport: "stdio", ...entry, mode: "optional" };
    // Muse refuses to start without "schema_version": 1, so a file we create (or one missing it) gets it.
    if (target.id === "muse" && !(base.trim() && getPath(parseDoc(base), ["schema_version"]))) {
      ops.push({ op: "set", path: [], key: "schema_version", value: 1 });
      inverse.unshift({ op: "remove", path: [], key: "schema_version" });
    }
    const extra = extraTarget(target.id);
    const at = typeof key === "string" ? [key] : [...key];
    ops.push({ op: "set", path: at, key: "monomem", value: extra ? shapeEntry(extra.shape, entry) : entry });
    inverse.unshift({ op: "remove", path: at, key: "monomem" });
    lines.push(`add the "monomem" memory server${opts.db ? ` (database ${opts.db})` : ""}`);
    if (opts.db) shared.dbs.add(opts.db);
  }
  if (ops.length === 0) return { change: null, already, conflicts, warnings };
  return { change: { client: target.id, label: target.label, file: target.file, before: text, ops, lines, inverse, allowEmpty: opts.forceEmpty }, already, conflicts, warnings };
}

export const HOOK_MARKER = "recall --budget-ms";
/**
 * Our own start-of-session hook: the recall command we write, any command line
 * naming this tool with recall, or the capture session-start hook.
 *
 * `onememory` and `claude-bridge` are matched too, because this package has
 * been renamed twice and the hook line is written into the USER's settings
 * file, where it stays until setup rewrites it. Matching only the current name
 * would make setup fail to recognise its own hook on every existing install
 * and bolt a second, duplicate one in beside it.
 */
const TOOL_NAMES = "(?:monomem|onememory|claude-bridge)";
// Case-insensitive: these names are matched against an installed PATH, and a
// path's casing is the user's, not ours. A checkout at D:\a\Monomem\Monomem
// or ~/Projects/OneMemory is the same tool. Matching case-sensitively made
// setup miss its own hook and plan a duplicate -- found by CI, whose checkout
// directory is capitalised, on a machine where the local one is not.
/**
 * A hook command of the old package (`npx -y onememory-mcp[@x] ...`) or an npx Monomem of another version
 * (`monomem@1.2.0`, `monomem@latest`) running `what` (a regex source): rewritten to the current command, never left
 * beside a new one.
 */
const oldNpxHook = (version: string, what: string): RegExp =>
  new RegExp(`npx -y (?:onememory-mcp(?:@[^\\s"]+)?|monomem@(?!${version.replace(/\./g, "\\.")}[\\s"])[^\\s"]+) (?:${what})(?![\\w-])`);
const oldStartHook = (version: string): RegExp => oldNpxHook(version, "recall|hook session-start");
const startRange = (doc: ReturnType<typeof parseDoc>, on: string): [number, number] => {
  const n = getPath(doc, ["hooks", on]);
  return n ? [n.start, n.end] : [0, 0];
};
const HOOK_DETECT = new RegExp(`recall --budget-ms|${TOOL_NAMES}[^\\n]{0,120}\\b(?:recall|hook session-start)\\b`, "i");

/**
 * Automatic memory: the Claude Code events the capture hooks run on, the `monomem hook <event>` each runs, and whether
 * it runs in the background (`async`: the agent does not wait for it). user-prompt is synchronous so the prompt is
 * recorded before the tools it causes; session-start (below) is synchronous because its output is the injected context.
 */
export const CAPTURE_HOOKS: ReadonlyArray<{ on: string; event: string; async: boolean; matcher?: string }> = [
  { on: "UserPromptSubmit", event: "user-prompt", async: false },
  // Advisory: what memory knows about a file, shown just before the agent reads it (never denies). Synchronous: its output is the context.
  { on: "PreToolUse", event: "file-context", async: false, matcher: "Read" },
  { on: "PostToolUse", event: "post-tool", async: true, matcher: "*" },
  { on: "PostToolUseFailure", event: "post-tool-failure", async: true, matcher: "*" },
  { on: "Stop", event: "stop", async: true },
  { on: "SubagentStop", event: "subagent-stop", async: true },
  { on: "SessionEnd", event: "session-end", async: true },
  // Claude Code only (R2-05): before /compact or an automatic compaction, the session so far is saved as its summary.
  { on: "PreCompact", event: "pre-compact", async: true },
];

/** Added for Claude Code only when MONOMEM_SUBAGENT_MEMORY=on is set where setup runs (hookHosts); synchronous: its output is the pack. */
export const SUBAGENT_START_HOOK: CaptureHook = { on: "SubagentStart", event: "subagent-start", async: false };

/** `monomem hook <event>` as a hook command (same launcher rules as buildHookCommand). */
export function buildCaptureCommand(e: SetupEnv, opts: Pick<SetupOptions, "command">, event: string, dbPath?: string): string {
  const useNpx = opts.command === "npx" || (opts.command === "auto" && runningFromNpxCache(e.cliPath));
  const db = dbArg(e, dbPath);
  // Every hook runs the installed (global) copy when there is one: pinned, no npx start-up, no download.
  const cli = useNpx && opts.command === "auto" && e.globalCliPath ? e.globalCliPath : e.cliPath;
  if (useNpx && cli === e.cliPath) return `npx -y monomem@${e.version} hook ${event}${db}`;
  return selfShellLine(`hook ${event}${db}`, selfOf(e, cli));
}

const CAPTURE_REWRITE = "replace the automatic memory hooks";

export interface OtherCopyHook {
  on: string;
  item: { hooks?: Array<{ command?: unknown }>; command?: unknown };
  /** The other copy's cli.js path as written: finds the entry again (unappend). */
  cli: string;
  problem: string;
}

/**
 * The standalone download: hook entries (start-of-session and capture events) whose command runs another Monomem copy's
 * cli.js (otherCopyProblem). Entries with comments inside are left alone, as elsewhere.
 */
export function otherCopyHooks(e: SetupEnv, text: string, host: HookHost, ons: string[] = [host.start.on, ...host.events.map((h) => h.on)]): OtherCopyHook[] {
  if (e.mode !== "bundle" || !text.trim()) return [];
  let doc: ReturnType<typeof parseDoc>;
  try {
    doc = parseDoc(text);
  } catch {
    return [];
  }
  const out: OtherCopyHook[] = [];
  for (const on of new Set(ons)) {
    for (const i of getPath(doc, ["hooks", on])?.items ?? []) {
      let item: OtherCopyHook["item"];
      try {
        item = JSON.parse(text.slice(i.start, i.end));
      } catch {
        continue;
      }
      const cmds = Array.isArray(item.hooks) ? item.hooks.map((x) => (typeof x?.command === "string" ? x.command : "")) : typeof item.command === "string" ? [item.command] : []; // Cursor: {command}
      for (const c of cmds) {
        const cli = hookCliPath(c);
        const problem = cli && /\s(?:recall|hook)\b/.test(c) ? otherCopyProblem(e, [cli]) : null;
        if (cli && problem) {
          out.push({ on, item, cli, problem });
          break;
        }
      }
    }
  }
  return out;
}

/** A hook command of another copy run by this download: the launcher changes, `recall ...` / `hook <event> ...` stays. */
export function moveHookCommand(e: SetupEnv, command: string, cli: string): string {
  const tail = hookCliPath(command) === cli ? /\s((?:recall|hook)\b.*)$/s.exec(command) : null;
  return tail ? selfShellLine(tail[1], selfOf(e)) : command;
}

export function planHook(e: SetupEnv, opts: SetupOptions, dbForHook?: string): { change: FileChange | null; already: boolean; conflict?: string } {
  return planHooks(e, opts, dbForHook, { recall: true, capture: false });
}

type CaptureHook = { on: string; event: string; async: boolean; matcher?: string };

/** An agent with command hooks: where they live, its start-of-session event, and its events mapped to `monomem hook <event>`. */
export interface HookHost {
  client: ClientId;
  label: string;
  /** Who "does" things, in the plan's wording. */
  agent: string;
  file: string;
  start: { on: string; matcher?: string };
  events: ReadonlyArray<CaptureHook>;
  /** Extra plan lines (notes). */
  notes?: string[];
  /** "cursor": ~/.cursor/hooks.json's own shape, start-of-session only (setup/cursor-hook.ts). */
  format?: "cursor";
}

/**
 * Every agent whose hooks setup can wire. All take the Claude Code shape ({hooks: {<Event>: [{matcher?, hooks: [{type:
 * "command", command}]}]}}) and send session_id / cwd / prompt / tool_name / tool_input / tool_response on stdin
 * (capture.ts reads Gemini's AfterAgent `prompt_response` too).
 *  - Codex: ~/.codex/hooks.json; events and fields from developers.openai.com/codex/hooks (async is documented there).
 *  - Gemini CLI: the "hooks" key of ~/.gemini/settings.json; BeforeAgent/AfterTool/AfterAgent/SessionEnd per
 *    geminicli.com/docs/hooks. Lifecycle matchers must match exactly, so SessionStart gets none; no async field.
 *  - Muse: the "hooks" key of its settings.json. Meta lists the same event names as Claude Code but does not publish the
 *    stdin fields or the allowed group keys, and it skips a group with a key it does not know, so ours carry nothing but
 *    the command (no matcher, no async) and are recognised by their command line alone. UNVERIFIED: the stdin field names.
 */
/**
 * Claude Code's SessionStart sources: a new session, /clear, and after a /compact (the compacted context loses what the
 * session-start hook printed, so it is printed again). The matcher setup wrote before is replaced on the next run (the new entry goes at the end of the list).
 */
export const CLAUDE_START_MATCHER = "startup|clear|compact";
const OLD_CLAUDE_START_MATCHER = "startup|clear";

export function hookHosts(e: SetupEnv): HookHost[] {
  const muse = detectClients(e).find((t) => t.id === "muse")!.file;
  return [
    {
      client: "claude-code",
      label: "Claude Code hook",
      agent: "Claude",
      file: join(claudeDir(e), "settings.json"),
      start: { on: "SessionStart", matcher: CLAUDE_START_MATCHER },
      // Subagent memory (prompt/subagent.ts) is opt-in: its SubagentStart pack is wired only when the person chose it.
      events: subagentMemoryOn(e.env) ? [...CAPTURE_HOOKS, SUBAGENT_START_HOOK] : CAPTURE_HOOKS,
    },
    {
      client: "codex",
      label: "Codex CLI hook",
      agent: "Codex",
      file: join(codexDir(e), "hooks.json"),
      start: { on: "SessionStart", matcher: "startup|clear" },
      events: [
        { on: "UserPromptSubmit", event: "user-prompt", async: false },
        { on: "PostToolUse", event: "post-tool", async: true, matcher: "*" },
        { on: "Stop", event: "stop", async: true },
      ],
      notes: ["note: Codex runs a new hook only after you trust it: type /hooks in Codex and approve the Monomem ones"],
    },
    {
      client: "gemini",
      label: "Gemini CLI hook",
      agent: "Gemini",
      file: join(e.home, ".gemini", "settings.json"),
      start: { on: "SessionStart" },
      events: [
        { on: "BeforeAgent", event: "user-prompt", async: false },
        { on: "AfterTool", event: "post-tool", async: false, matcher: "*" },
        { on: "AfterAgent", event: "stop", async: false },
        { on: "SessionEnd", event: "session-end", async: false },
      ],
    },
    {
      client: "muse",
      label: "Muse hook",
      agent: "Muse",
      file: muse,
      start: { on: "SessionStart" },
      events: ["UserPromptSubmit:user-prompt", "PostToolUse:post-tool", "PostToolUseFailure:post-tool-failure", "Stop:stop", "SubagentStop:subagent-stop", "SessionEnd:session-end"].map((x) => {
        const [on, event] = x.split(":");
        return { on, event, async: false };
      }),
    },
    { client: "cursor", label: "Cursor hook", agent: "Cursor", file: join(e.home, ".cursor", "hooks.json"), start: { on: "sessionStart" }, events: [], format: "cursor" },
  ];
}

/**
 * The hooks to add to ~/.claude/settings.json: the start-of-session context (`recall`, unless one of ours is already
 * there) and, with `capture`, one entry per CAPTURE_HOOKS event (each only if that event has no monomem hook yet).
 * With capture the start-of-session entry is `hook session-start`, which prints the same context and also does the
 * capture housekeeping. Existing entries, ours or anyone's, are never touched; every addition has its own undo op.
 * `upgradeOnly` (with capture): only rewrite capture hooks of the old package / another npx version, add none.
 */
export function planHooks(e: SetupEnv, opts: SetupOptions, dbForHook: string | undefined, want: { recall: boolean; capture: boolean; upgradeOnly?: boolean }, host: HookHost = hookHosts(e)[0]): { change: FileChange | null; already: boolean; conflict?: string } {
  // Cursor gets the start-of-session hook only (no capture hooks), so a capture-only plan has nothing to add or report.
  if (host.format === "cursor") return want.recall && !want.upgradeOnly ? planCursorHook(e, opts, dbForHook, host) : { change: null, already: false };
  const file = host.file;
  const text = readTextFile(file);
  if (text === "" && !opts.forceEmpty) return { change: null, already: false, conflict: EMPTY_FILE_MSG(file) };
  const doc = text && text.trim() ? parseDoc(text) : null;
  const has = (on: string, re: RegExp): boolean => {
    const arr = doc ? getPath(doc, ["hooks", on]) : null;
    return !!arr && re.test(text!.slice(arr.start, arr.end));
  };
  const ops: Op[] = [];
  const inverse: Op[] = [];
  const lines: string[] = [];
  // The standalone download over an earlier (npm) install: those hooks move to this download, same place and settings.
  // ponytail: undo finds the moved entry by its command ("hook <event>"); with a second Monomem hook on the same event the
  // first one goes back instead (same commands, order differs).
  const moved = text ? otherCopyHooks(e, text, host, [...(want.recall ? [host.start.on] : []), ...(want.capture ? host.events.map((h) => h.on) : [])]) : [];
  for (const m of moved) {
    const hooks = (m.item.hooks ?? []).map((x) => (typeof x?.command === "string" ? { ...x, command: moveHookCommand(e, x.command, m.cli) } : x));
    const back = /\b(recall --budget-ms|hook [\w-]+)/.exec(JSON.stringify(hooks))?.[1] ?? HOOK_MARKER;
    ops.push({ op: "unappend", path: ["hooks"], key: m.on, marker: m.cli }, { op: "append", path: ["hooks"], key: m.on, value: { ...m.item, hooks } });
    inverse.unshift({ op: "append", path: ["hooks"], key: m.on, value: m.item });
    inverse.unshift({ op: "unappend", path: ["hooks"], key: m.on, marker: back });
  }
  if (moved.length) lines.push(`move ${host.agent}'s Monomem hooks (${moved.length}) to this download, same place and settings: a hook ${moved[0].problem}`);
  // The old package's start-of-session hook (`npx -y onememory-mcp@<v> recall|hook session-start`) is rewritten to the current command.
  const oldNpx = want.recall && doc ? oldStartHook(e.version).exec(text!.slice(...startRange(doc, host.start.on))) : null;
  const oldEntry = oldNpx ? getPath(doc!, ["hooks", host.start.on])?.items?.find((i) => text!.slice(i.start, i.end).includes(oldNpx[0])) : undefined;
  if (oldNpx && oldEntry) {
    let old: { hooks?: Array<{ command?: unknown }> } | null = null;
    try {
      old = JSON.parse(text!.slice(oldEntry.start, oldEntry.end));
    } catch {
      /* comments inside the entry: leave the old hook alone */
    }
    const command = want.capture ? buildCaptureCommand(e, opts, "session-start", dbForHook) : buildHookCommand(e, opts, dbForHook);
    const matcher = host.start.matcher && (old as { matcher?: unknown } | null)?.matcher === OLD_CLAUDE_START_MATCHER ? { matcher: host.start.matcher } : {};
    const nu = old && Array.isArray(old.hooks) ? { ...old, ...matcher, hooks: old.hooks.map((x) => (typeof x?.command === "string" && x.command.includes(oldNpx[0]) ? { ...x, command } : x)) } : null;
    if (old && nu) {
      ops.push({ op: "unappend", path: ["hooks"], key: host.start.on, marker: oldNpx[0] }, { op: "append", path: ["hooks"], key: host.start.on, value: nu });
      inverse.unshift({ op: "append", path: ["hooks"], key: host.start.on, value: old });
      inverse.unshift({ op: "unappend", path: ["hooks"], key: host.start.on, marker: want.capture ? "hook session-start" : HOOK_MARKER });
      lines.push(
        /onememory-mcp/.test(oldNpx[0])
          ? `replace the start-of-session hook from the old onememory-mcp package with the current Monomem one (same place, same settings)`
          : `rewrite the start-of-session hook: it ${pinProblem(oldNpx[0], e.version)} (same place, same settings)`
      );
    }
  } else if (doc && host.start.matcher === CLAUDE_START_MATCHER && has(host.start.on, HOOK_DETECT)) {
    // Ours is already there: replace a "startup|clear" entry setup wrote earlier (it moves to the end of the list; no second entry).
    const items = getPath(doc, ["hooks", host.start.on])?.items ?? [];
    for (const marker of ["hook session-start", HOOK_MARKER]) {
      const first = items.find((i) => text!.slice(i.start, i.end).includes(marker));
      if (!first) continue;
      let old: { matcher?: unknown } | null = null;
      try {
        old = JSON.parse(text!.slice(first.start, first.end));
      } catch {
        /* comments inside the entry: leave it alone */
      }
      if (old && old.matcher === OLD_CLAUDE_START_MATCHER) {
        ops.push({ op: "unappend", path: ["hooks"], key: host.start.on, marker }, { op: "append", path: ["hooks"], key: host.start.on, value: { ...old, matcher: CLAUDE_START_MATCHER } });
        inverse.unshift({ op: "append", path: ["hooks"], key: host.start.on, value: old });
        inverse.unshift({ op: "unappend", path: ["hooks"], key: host.start.on, marker });
        lines.push(`also show your notes again after Claude Code compacts a conversation (start-of-session hook matcher "${OLD_CLAUDE_START_MATCHER}" becomes "${CLAUDE_START_MATCHER}")`);
      }
      break;
    }
  } else if (want.recall && !has(host.start.on, HOOK_DETECT)) {
    const command = want.capture ? buildCaptureCommand(e, opts, "session-start", dbForHook) : buildHookCommand(e, opts, dbForHook);
    const hooks = [{ type: "command", command }];
    ops.push({ op: "append", path: ["hooks"], key: host.start.on, value: host.start.matcher ? { matcher: host.start.matcher, hooks } : { hooks } });
    inverse.unshift({ op: "unappend", path: ["hooks"], key: host.start.on, marker: want.capture ? "hook session-start" : HOOK_MARKER });
    lines.push(`add a start-of-session hook that shows your recent notes to ${host.agent} (your existing hooks stay as they are)`);
  }
  if (want.capture) {
    let added = 0;
    let rewritten = 0;
    for (const h of host.events) {
      const arr = doc ? getPath(doc, ["hooks", h.on]) : null;
      const old = arr ? oldNpxHook(e.version, `hook ${h.event}`).exec(text!.slice(arr.start, arr.end)) : null;
      const item = old ? arr!.items?.find((i) => text!.slice(i.start, i.end).includes(old[0])) : undefined;
      if (old && item) {
        let was: { hooks?: Array<{ command?: unknown }> } | null = null;
        try {
          was = JSON.parse(text!.slice(item.start, item.end));
        } catch {
          /* comments inside the entry: leave it alone */
        }
        if (was && Array.isArray(was.hooks)) {
          const command = buildCaptureCommand(e, opts, h.event, dbForHook);
          const nu = { ...was, hooks: was.hooks.map((x) => (typeof x?.command === "string" && x.command.includes(old[0]) ? { ...x, command } : x)) };
          ops.push({ op: "unappend", path: ["hooks"], key: h.on, marker: old[0] }, { op: "append", path: ["hooks"], key: h.on, value: nu });
          inverse.unshift({ op: "append", path: ["hooks"], key: h.on, value: was });
          inverse.unshift({ op: "unappend", path: ["hooks"], key: h.on, marker: `hook ${h.event}` });
          rewritten++;
        }
        continue;
      }
      if (want.upgradeOnly) continue;
      // Ours: a command line naming this tool (the package or its cli.js path) with `hook <event>`; another tool's
      // hook is not. The retired names count: the command line lives in the USER's settings file and still holds
      // whatever path was installed then, so matching only the current name would add a duplicate hook on upgrade.
      if (has(h.on, new RegExp(`${TOOL_NAMES}[^\\n]{0,160}\\bhook ${h.event}(?![\\w-])`, "i"))) continue;
      const hook = { type: "command", command: buildCaptureCommand(e, opts, h.event, dbForHook), ...(h.async ? { async: true } : {}) };
      ops.push({ op: "append", path: ["hooks"], key: h.on, value: h.matcher ? { matcher: h.matcher, hooks: [hook] } : { hooks: [hook] } });
      inverse.unshift({ op: "unappend", path: ["hooks"], key: h.on, marker: `hook ${h.event}` });
      added++;
    }
    if (added) lines.push(`record what ${host.agent} does in every project (files, commands, errors) into Monomem, stored only on this machine (MONOMEM_CAPTURE=off turns it off)`);
    // The hook processes read MONOMEM_SUBAGENT_MEMORY from the app's environment: Claude Code passes its settings "env" to them.
    if (host.events.includes(SUBAGENT_START_HOOK) && !want.upgradeOnly) {
      const set = doc ? getPath(doc, ["env"]) : undefined;
      const now = set ? getMember(set, "MONOMEM_SUBAGENT_MEMORY") : undefined;
      if (!now) {
        ops.push({ op: "set", path: ["env"], key: "MONOMEM_SUBAGENT_MEMORY", value: "on" });
        inverse.unshift({ op: "remove", path: ["env"], key: "MONOMEM_SUBAGENT_MEMORY" });
        lines.push(`give ${host.agent}'s subagents up to 10 lines of memory when they start, and keep one short note of what each found (MONOMEM_SUBAGENT_MEMORY=on in its settings "env")`);
      }
    }
    if (rewritten) lines.push(`${CAPTURE_REWRITE} (${rewritten}) from the old onememory-mcp package (or another npx version) with the installed Monomem, same place and settings`);
  }
  if (!ops.length) return { change: null, already: true };
  if (host.notes) lines.push(...host.notes);
  return {
    change: { client: host.client, label: host.label, file, before: text, ops, lines, inverse, allowEmpty: opts.forceEmpty },
    already: false,
  };
}

// ---- diff (shown to the person) ------------------------------------------------------------------------------------------

const SECRET_LINE = /("[^"\n]*(?:TOKEN|KEY|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)[^"\n]*"\s*:\s*)"[^"\n]*"/gi;
// Paths, ports and Monomem's own non-secret switches and labels print as they are; every other ALL_CAPS value is masked.
const PLAIN_ENV_KEY = /_(PATH|HOME|DIR|FILE|PORT|HOST|BIND|TIMEZONE)$|^MONOMEM_(CLIENT|TOOLS|CAPTURE|LINT|EMBEDDINGS|SPACES?|PROFILE)$/;
const ENV_STYLE_LINE = /("([A-Z][A-Z0-9_]{2,})"\s*:\s*)"[^"\n]*"/g;
// Command-line style secrets: an "args" array element after --token / --api-key / --key / --password / --secret (next element or --flag=value),
// and secret-named URL query parameters.
const ARG_NEXT = /("--?(?:token|api[-_]?key|key|password|passwd|secret|auth(?:orization)?|bearer)"\s*,\s*)"[^"\n]*"/gi;
const ARG_EQ = /("--?(?:token|api[-_]?key|key|password|passwd|secret|auth(?:orization)?|bearer)=)[^"\n]*"/gi;
const QUERY_SECRET = /([?&](?:api[_-]?key|access[_-]?token|token|key|secret|password)=)[^&\s"'#]+/gi;
const URL_CREDS = /(\b\w{1,20}:\/\/[^\s:@/"]{1,100}:)[^\s@/"]{1,200}@/g;

/** Hide values that could be secrets in a diff shown on screen: secret-looking keys, any ALL_CAPS env value that is not a plain path/port/etc., and user:pass@ in URLs. */
export function redact(s: string): string {
  return s
    .replace(SECRET_LINE, '$1"***"')
    .replace(ENV_STYLE_LINE, (m, pre: string, key: string) => (PLAIN_ENV_KEY.test(key) ? m : `${pre}"***"`))
    .replace(URL_CREDS, "$1***@")
    .replace(ARG_NEXT, '$1"***"')
    .replace(ARG_EQ, '$1***"')
    .replace(QUERY_SECRET, "$1***");
}

type DiffOp = readonly [" " | "-" | "+", string];
/** Longest-common-subsequence edit script; past the size cap the whole middle is one `-` block then one `+` block. */
function middleOps(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) return [...a.map((l): DiffOp => ["-", l]), ...b.map((l): DiffOp => ["+", l])]; // ponytail: cap, upgrade to Myers if configs ever get this big
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  const out: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) out.push([" ", a[i++]]), j++;
    else if (j < m && (i === n || t[i * w + j + 1] >= t[(i + 1) * w + j])) out.push(["+", b[j++]]);
    else out.push(["-", a[i++]]);
  }
  return out;
}

/** A small, exact line diff: only lines that really change get - or +; unchanged runs keep 2 lines of context and long ones are cut with "...". */
export function lineDiff(before: string, after: string, file: string): string[] {
  const a = before.replace(/\r\n/g, "\n").split("\n");
  const b = after.replace(/\r\n/g, "\n").split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ops: DiffOp[] = [
    ...a.slice(0, head).map((l): DiffOp => [" ", l]),
    ...middleOps(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map((l): DiffOp => [" ", l]),
  ];
  // An args array has the secret on the line AFTER "--token": mask whole files (line count unchanged), then look each line up.
  const masked = new Map<string, string>();
  for (const arr of [a, b]) {
    const m = redact(arr.join("\n")).split("\n");
    arr.forEach((l, i) => m[i] !== l && masked.set(l, m[i]));
  }
  const red = (l: string): string => masked.get(l) ?? redact(l);
  const ctx = 2;
  const first = ops.findIndex((o) => o[0] !== " ");
  const last = ops.length - 1 - [...ops].reverse().findIndex((o) => o[0] !== " ");
  const from = Math.max(0, first - ctx);
  const out = [`--- ${file}${before === "" ? " (new file)" : ""}`, `+++ ${file}`, `@@ line ${from + 1} @@`];
  for (let k = from; k <= Math.min(ops.length - 1, last + ctx); k++) {
    const [c, l] = ops[k];
    if (c === "-" && before === "") continue;
    if (c === " ") {
      let run = k;
      while (run < ops.length && run <= last && ops[run][0] === " ") run++;
      // An unchanged stretch between two changes: its first and last 2 lines, the rest elided.
      if (k > first && run <= last && run - k > 2 * ctx + 1) {
        for (let x = k; x < k + ctx; x++) out.push("  " + red(ops[x][1]));
        out.push("  ...");
        for (let x = run - ctx; x < run; x++) out.push("  " + red(ops[x][1]));
        k = run - 1;
        continue;
      }
    }
    out.push(`${c} ` + red(l));
  }
  return out;
}

// ---- writing: backup + atomic + re-read ----------------------------------------------------------------------------------

export interface WrittenChange {
  /** Which client this entry configured, so callers can group by vendor ("shortcut": the Start menu / Applications entry). */
  client: ClientId | "shortcut" | "git-hook";
  file: string;
  /** Resolved real file (the target of a symlink). */
  real: string;
  backup: string | null;
  createdFile: boolean;
  afterSha: string;
  inverse: Op[];
  label: string;
  format?: "toml";
  /** A folder setup created around the file (the macOS .app); undo removes it with the file. */
  createdDir?: string;
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

export function stamp(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function renameWithRetry(from: string, to: string): void {
  // Windows can refuse a rename for a moment while antivirus or another program has the file open.
  for (let i = 0; ; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // About 2 seconds elsewhere; about 7 on Windows, where antivirus and indexers hold files longer.
      const tries = process.platform === "win32" ? 12 : 8;
      if (i < tries && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
        sleepSync(process.platform === "win32" ? Math.min(100 * (i + 1), 800) : 60 * (i + 1));
        continue;
      }
      throw err;
    }
  }
}

function writeAtomic(real: string, text: string, mode: number | null): void {
  const tmp = join(dirname(real), `.${basename(real)}.monomem-tmp-${process.pid}-${randomBytes(3).toString("hex")}`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeSync(fd, text);
    try {
      fsyncSync(fd);
    } catch {
      /* some filesystems refuse; the rename is still atomic */
    }
  } finally {
    closeSync(fd);
  }
  try {
    if (mode !== null && process.platform !== "win32") chmodSync(tmp, mode);
    renameWithRetry(tmp, real);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      /* gone */
    }
    throw err;
  }
}

/**
 * Apply `change.ops` to the file as it is RIGHT NOW. If the file changes between our read and the rename (Claude Code
 * rewrites ~/.claude.json while it runs) the edit is re-applied to the newer text, up to 5 times. After the rename the
 * file is read back and the edit must still be there.
 */
export function writeChange(e: SetupEnv, change: FileChange): WrittenChange | null {
  const file = change.file;
  let real = file;
  try {
    real = realpathSync(file); // a symlinked config is edited at its target, so the link survives
  } catch {
    let isLink = false;
    try {
      isLink = lstatSync(file).isSymbolicLink();
    } catch {
      /* not there at all: fine, it will be created */
    }
    if (isLink) throw new JsonEditError(`${file} is a link to a file that does not exist; nothing was written (fix or remove the link, then run setup again)`);
    mkdirSync(dirname(file), { recursive: true });
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    let buf: Buffer | null = null;
    try {
      buf = readFileSync(real);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    if (buf && buf.length === 0 && !change.allowEmpty) throw new JsonEditError(EMPTY_FILE_MSG(file));
    const current = buf ? buf.toString("utf8") : null;
    if (buf && current !== null && Buffer.from(current, "utf8").compare(buf) !== 0) throw new JsonEditError(`${file} is not valid UTF-8 text; nothing was written`);
    if (current !== null && appliedFor(current, change.ops, change.format)) return null; // already in place (someone else added it in the meantime)
    const next = applyFor(current ?? "", change.ops, change.format);
    let backup: string | null = null;
    if (buf) {
      backup = `${real}.monomem-backup-${stamp(e.now())}`;
      for (let n = 1; existsSync(backup); n++) backup = `${real}.monomem-backup-${stamp(e.now())}-${n}`;
      const bfd = openSync(backup, "wx", 0o600);
      try {
        writeSync(bfd, buf);
      } finally {
        closeSync(bfd);
      }
    }
    let mode: number | null = null;
    try {
      mode = statSync(real).mode & 0o777;
    } catch {
      /* new file */
    }
    // Last look before the swap: unchanged since we computed `next`?
    let again: Buffer | null = null;
    try {
      again = readFileSync(real);
    } catch {
      /* still absent */
    }
    if ((again === null) !== (buf === null) || (again && buf && again.compare(buf) !== 0)) {
      if (backup) unlinkSync(backup);
      sleepSync(40);
      continue; // changed under us: redo the edit on the newer text
    }
    writeAtomic(real, next, mode);
    // Read back: our edit must be there (a program holding an older copy could have written it over).
    const back = readFileSync(real, "utf8");
    const stillThere = appliedFor(back, change.ops, change.format);
    if (stillThere) return { client: change.client, file, real, backup, createdFile: buf === null, afterSha: sha(back), inverse: change.inverse, label: change.label, ...(change.format ? { format: change.format } : {}) };
    if (attempt === 4) throw new Error(`${file} keeps being rewritten by another program, so the change did not stay. Close the assistant that owns that file and run setup again.`);
    sleepSync(80);
  }
  throw new Error(`${file} changed while I was working on it; run setup again (close the assistant that owns it first).`);
}

// ---- undo history ----------------------------------------------------------------------------------------------------------

export interface HistorySession {
  id: string;
  at: string;
  version: string;
  undone?: boolean;
  changes: WrittenChange[];
  /** Databases setup opened, with the schema version each had BEFORE (null: none yet), so --undo can say what rolling back needs. */
  dbs?: Array<{ path: string; before: number | null }>;
  /** An old claude-bridge entry was replaced in this session. */
  migratedLegacy?: boolean;
  /** The PATH entry this session added (install.ts): undo removes exactly it. */
  path?: PathEntry;
}

/** The data folder: MONOMEM_HOME, else ~/.monomem. */
export function dataHome(e: SetupEnv): string {
  let home = e.env.MONOMEM_HOME?.trim();
  // One pair of matching quotes is removed, as resolveDataDir (config.ts) does at run time; otherwise setup judges another folder.
  if (home && home.length >= 2 && (home[0] === '"' || home[0] === "'") && home[home.length - 1] === home[0]) home = home.slice(1, -1).trim();
  return home ?resolve(home.replace(/^~(?=$|[\\/])/, e.home)) : join(e.home, ".monomem");
}

/**
 * The folder the server opens for an entry that names none: MONOMEM_HOME, else what config.ts picks under the home
 * folder (~/.monomem, or ~/.onememory while only that one holds a store; homeDataDir is shared, so they agree).
 */
export function runtimeHome(e: SetupEnv): string {
  return e.env.MONOMEM_HOME?.trim() ? dataHome(e) : homeDataDir(e.home).dir;
}

export function historyFile(e: SetupEnv): string {
  return join(dataHome(e), "setup-history.json");
}

export function readHistory(e: SetupEnv): HistorySession[] {
  try {
    const v = JSON.parse(readFileSync(historyFile(e), "utf8")) as unknown;
    return Array.isArray(v) ? (v as HistorySession[]) : [];
  } catch {
    return [];
  }
}

export function saveHistory(e: SetupEnv, all: HistorySession[]): void {
  const f = historyFile(e);
  // privateDir, not mkdirSync: on Windows it locks a NEW folder to you and SYSTEM, and this is often setup's first write.
  privateDir(dirname(f), { platform: e.platform, env: e.env });
  writeAtomic(f, JSON.stringify(all, null, 2) + "\n", 0o600);
}

/**
 * `--undo` puts the configuration back; it never touches a database. If the old claude-bridge entry came back after the
 * database was upgraded, that old program cannot open the upgraded file, so say exactly how to go back.
 */
async function reportDatabaseAfterUndo(s: HistorySession, io: SetupIO): Promise<void> {
  const { Store } = await import("./store.js");
  const upgraded: Array<{ path: string; before: number; now: number }> = [];
  for (const d of s.dbs ?? []) {
    const now = Store.peekSchemaVersion(d.path);
    if (d.before !== null && now !== null && now > d.before) upgraded.push({ path: d.path, before: d.before, now });
  }
  if (!s.migratedLegacy || upgraded.length === 0) {
    io.out("Your notes (the database) were not touched" + (s.migratedLegacy ? " and were not upgraded by setup." : "."));
    return;
  }
  io.out("\nIMPORTANT: your notes were NOT rolled back, only the configuration was.");
  for (const u of upgraded) {
    const bak = `${u.path}.pre-v${u.now}-backup`;
    io.out(`  ${u.path} was upgraded from schema v${u.before} to v${u.now}. The old claude-bridge program cannot open an upgraded database,`);
    io.out("  so the restored entry will fail until you do ONE of these:");
    io.out("   A. Keep the new database and use Monomem:  monomem setup   (it will reconnect you).");
    io.out(`   B. Go fully back (notes written since the upgrade are lost, so run \`monomem backup --out <folder>\` first if you want them):`);
    io.out("        1. Close every assistant and program that uses the database.");
    io.out(`        2. Move the safety copy over it:  ${bak}  ->  ${u.path}`);
    io.out(`        3. Delete  ${u.path}-wal  and  ${u.path}-shm  if they exist (they belong to the upgraded file).`);
    if (!existsSync(bak)) io.out(`      (I do not see ${bak}; if it was removed, option B is not possible.)`);
  }
}
export async function undoLast(e: SetupEnv, io: SetupIO): Promise<number> {
  const all = readHistory(e);
  const idx = [...all.keys()].reverse().find((i) => !all[i].undone);
  if (idx === undefined) {
    io.out("Nothing to undo: setup has not changed any file on this computer (or it was already undone).");
    return 0;
  }
  const s = all[idx];
  io.out(`Undoing the setup from ${s.at}:`);
  const unlock = (await import("./setup/lock-data-folder.js")).restoreDataFolderLock(e, dataHome(e));
  if (unlock) io.out(`  ${unlock}`);
  if (undoSession(e, io, s) === 0) {
    s.undone = true;
    saveHistory(e, all);
    io.out("Done. Restart any assistant that was open.");
    await reportDatabaseAfterUndo(s, io);
    return 0;
  }
  return 1;
}

/** Put back every file one setup session changed (newest change first). Returns how many could not be undone. */
export function undoSession(e: SetupEnv, io: SetupIO, s: HistorySession): number {
  let failed = 0;
  if (s.path) failed += undoPath(e, io, s.path); // added last, so taken out first
  for (const c of [...s.changes].reverse()) {
    try {
      const current = existsSync(c.real) ? readFileSync(c.real, "utf8") : null;
      if (current === null) {
        io.out(`  ${c.file}: already gone, nothing to do`);
        continue;
      }
      if (sha(current) === c.afterSha) {
        // Untouched since we wrote it: put the exact original back.
        if (c.createdFile) {
          unlinkSync(c.real);
          if (c.createdDir) rmSync(c.createdDir, { recursive: true, force: true });
          io.out(`  ${c.file}: removed (setup had created it)`);
        } else if (c.backup && existsSync(c.backup)) {
          const orig = readFileSync(c.backup);
          writeAtomic(c.real, orig.toString("utf8"), statSync(c.real).mode & 0o777);
          io.out(`  ${c.file}: restored from ${c.backup}`);
        } else {
          io.err(`  ${c.file}: the backup ${c.backup} is missing; nothing was changed`);
          failed++;
        }
        continue;
      }
      // The program changed the file since (Claude Code does). Undo only OUR change; keep theirs.
      const reverted = applyFor(current, c.inverse, c.format);
      if (reverted === current) io.out(`  ${c.file}: our change is not there any more, nothing to do`);
      else {
        const backup = `${c.real}.monomem-backup-${stamp(e.now())}-before-undo`;
        copyFileSync(c.real, backup);
        writeAtomic(c.real, reverted, statSync(c.real).mode & 0o777);
        io.out(`  ${c.file}: it had changed since setup, so only the Monomem change was taken out (copy of the file as it was: ${backup})`);
      }
    } catch (err) {
      failed++;
      io.err(`  ${c.file}: could not undo (${(err as Error).message}). Your backup is ${c.backup ?? "(none; the file was new)"}`);
    }
  }
  return failed;
}

function undoPath(e: SetupEnv, io: SetupIO, p: PathEntry): number {
  try {
    const removed = removeFromPath(p, p.kind === "registry" ? (e.userPath ?? windowsUserPath()) : undefined);
    io.out(removed ? `  ${p.where}: took out ${p.dir} (setup had added it)` : `  ${p.where}: ${p.dir} is not there any more, nothing to do`);
    return 0;
  } catch (err) {
    io.err(`  ${p.where}: could not take out ${p.dir} (${(err as Error).message}). Remove it by hand.`);
    return 1;
  }
}

// ---- the command --------------------------------------------------------------------------------------------------------------

function describeSchema(v: number | null, current: number): string {
  if (v === null) return "no database there yet (or it cannot be read); a new one will be created when you go ahead";
  if (v === current) return `schema v${v}, up to date`;
  if (v < current) return `schema v${v}; this version upgrades it to v${current}, and first saves a safety copy next to it (<database>.pre-v${current}-backup). The upgrade is one-way: close Claude Code and anything else using this database first`;
  return `schema v${v} is NEWER than this version (v${current}); setup will not open it`;
}

export async function runSetup(e: SetupEnv, io: SetupIO, opts: SetupOptions): Promise<number> {
  if (!nodeIsOk(e.nodeVersion)) {
    io.err(
      `Monomem needs Node.js ${MIN_NODE_TEXT} or newer, and this computer has Node ${e.nodeVersion}.\n` +
        `  Fix: install Node 22.16+ or 24 LTS (https://nodejs.org), open a NEW terminal, check with:  node -v\n` +
        "  Then run this again. Nothing was changed. (Can't upgrade Node? Docker works too: see INSTALL.md.)"
    );
    return 1;
  }
  if (opts.undo) return opts.dryRun ? (await import("./setup/undo-preview.js")).undoPreview(e, io) : undoLast(e, io);
  if (opts.actionGuard) return (await import("./action-guard-setup.js")).runActionGuardSetup(e, io, opts);
  // The standalone download: app settings and hooks must name the folder's permanent home (install.ts), not the folder it
  // was unpacked in (Downloads, a temp copy of a zip). Everything below plans with the home's paths; the copy is a listed step.
  let placement: { from: string; to: string } | null = null;
  let shortcut: import("./install.js").ShortcutPlan | null = null;
  let pathStep: PathEntry | null = null;
  let pathSkipped: PathEntry | null = null;
  if (e.mode === "bundle") {
    const inst = await import("./install.js");
    const root = inst.bundleRoot(e.cliPath);
    const home = inst.installDir(e);
    if (!inst.samePath(root, home, e.platform)) {
      placement = { from: root, to: home };
      e = { ...e, execPath: inst.rebase(e.execPath, root, home), cliPath: inst.rebase(e.cliPath, root, home) };
    }
    const sp = inst.shortcutPlan(e, home);
    if (!existsSync(sp.file)) shortcut = sp;
    // PATH: asked as a step of the plan, or --path; --yes alone leaves it out (it changes every terminal, not one app).
    const pathWanted = opts.path === "yes" || (opts.path !== "no" && !opts.yes);
    pathStep = opts.path === "no" ? null : pathPlan(e, home, e.platform === "win32" ? (e.userPath ?? windowsUserPath()) : undefined);
    if (pathStep && !pathWanted) {
      pathSkipped = pathStep;
      pathStep = null;
    }
  }
  const extra = !!placement || !!shortcut || !!pathStep;
  if (e.globalCliPath === undefined && opts.command === "auto" && runningFromNpxCache(e.cliPath)) e = { ...e, globalCliPath: detectGlobalCli(e) ?? null };

  // Old-style names (ONEMEMORY_*, CLAUDE_BRIDGE_*) in the shell count as MONOMEM_*, exactly as at run time. A copy, so the
  // caller's env is left as it was.
  { const env = { ...e.env }; applyLegacyEnv(env); e = { ...e, env }; }
  // A database pinned in the shell (MONOMEM_DB_PATH, or an old-style twin) must also reach the app's entry,
  // because the app will not run inside this shell.
  const envDb = (e.env.MONOMEM_DB_PATH || "").trim();
  if (!opts.db && envDb) opts = { ...opts, db: envDb };
  // The same for a data folder set with MONOMEM_HOME: without it in the entry, the app would use ~/.monomem instead.
  // And for notes still in ~/.onememory (no ~/.monomem store yet): the server opens them by default today, but only
  // until something creates ~/.monomem/state.db, so every entry and hook names that folder outright.
  const legacyHome = !opts.home && !e.env.MONOMEM_HOME?.trim() && homeDataDir(e.home).why === "legacy-home";
  if (!opts.home && runtimeHome(e) !== resolve(join(e.home, ".monomem"))) opts = { ...opts, home: runtimeHome(e) };
  if (!opts.terse) {
    io.out(`Monomem setup (version ${e.version})`);
    io.out(e.mode === "bundle" ? `  Built-in runtime (Node ${e.nodeVersion}): OK\n` : `  Node ${e.nodeVersion}: OK\n`);
  }
  if (legacyHome) io.out(`Your notes are in ${opts.home} (the folder from when Monomem was called OneMemory; there is no ~/.monomem store), so each app entry and hook setup writes gets MONOMEM_HOME=${opts.home} and keeps using them.\n`);
  else if (opts.home) io.out(`MONOMEM_HOME is set (${opts.home}), so each app entry setup writes gets MONOMEM_HOME too and uses that data folder.\n`);
  if (!opts.terse) { const l = embeddingsSetupLine(opts.embeddings, e.env, !!opts.httpEntry); if (l) io.out(l + "\n"); }
  if (opts.only) {
    const bad = opts.only.filter((x) => !(CLIENT_IDS as readonly string[]).includes(x));
    if (bad.length) {
      io.err(`Unknown client: ${bad.join(", ")}. Choose from: ${CLIENT_IDS.join(", ")}.`);
      return 1;
    }
  }
  const found = detectClients(e);
  if (!opts.terse) {
    io.out("What I found:");
    for (const t of found) {
      if ((t.id === "project" && !t.exists) || (!t.exists && !t.present)) continue;
      io.out(`  ${t.label.padEnd(26)} ${(t.exists ? "found" : "installed, no config file yet").padEnd(30)}  ${t.present ? t.file : ""}`.trimEnd());
    }
    const missing = found.filter((t) => t.id !== "project" && !t.exists && !t.present).map((t) => t.label); // one line, not one row each
    if (missing.length) io.out(`  Not found: ${missing.join(", ")}`);
    io.out("");
  }

  let plan: SetupPlan = { nodeOk: true, found, changes: [], dbs: [], warnings: [], already: [], conflicts: [], };
  const { Store: StoreForCount } = await import("./store.js");
  const noteCount = (db: string): number => StoreForCount.peekNoteCount(db);
  let shared: SharedPlan = { dbs: new Set<string>(), noteCount };
  const planApps = (): void => {
    plan = { nodeOk: true, found, changes: [], dbs: [], warnings: [], already: [], conflicts: [] };
    shared = { dbs: new Set<string>(), noteCount };
    for (const t of found) {
      if (opts.only && !opts.only.includes(t.id)) continue;
      const asked = !!opts.only?.includes(t.id) || (t.id === "project" && opts.project);
      if (!t.present && !asked) continue; // an app that is not installed is left alone unless you name it
      const r = planFile(e, opts, t, shared);
      plan.already.push(...r.already);
      plan.conflicts.push(...r.conflicts);
      plan.warnings.push(...r.warnings);
      if (r.change) plan.changes.push(r.change);
    }
  };
  let offeredRemoval = false;
  try {
    planApps();
    // An old entry beside a "monomem" one: at a terminal (or a dry run) plan its removal so the diff shows it; it is applied only after a typed yes.
    if (shared.dupOld && !opts.yes && (io.interactive || opts.dryRun)) {
      opts = { ...opts, removeOld: true };
      planApps();
      offeredRemoval = true;
    }
  } catch (err) {
    io.err(`I could not read a configuration file safely, so I stopped before changing anything:\n  ${(err as Error).message}`);
    return 1;
  }
  const { Store, SCHEMA_VERSION } = await import("./store.js");
  const { DB_PATH } = await import("./config.js");
  const primaryDb = opts.db ?? [...shared.dbs][0] ?? (opts.home ? join(opts.home, "state.db") : DB_PATH);
  const dbs = shared.dbs.size ? [...shared.dbs] : [primaryDb];
  plan.dbs = dbs;
  for (const d of dbs) {
    const v = Store.peekSchemaVersion(d);
    if (v !== null && v > SCHEMA_VERSION) plan.conflicts.push(`database ${d} is at schema v${v}, which is newer than this version (v${SCHEMA_VERSION}); install the newest monomem`);
  }

  if (plan.changes.length === 0 && plan.conflicts.length === 0 && !extra) {
    if (plan.already.length === 0) {
        io.out("I found no app to connect on this computer (none of the supported apps is installed), so nothing was changed. That is fine. What to do next:");
        io.out(`  1. If you use one of these, name it and I will create its settings file:  monomem connect claude-code   (also: ${CLIENT_IDS.filter((i) => i !== "project" && i !== "claude-code").join(", ")})`);
        io.out("  2. Or connect an app by hand: it needs the command  monomem mcp  (see INSTALL.md), or for a web connection run  monomem keys add <app-name>  and paste what it prints.");
        io.out("  3. Not sure? Run  monomem check --setup  to see what Monomem can find.");
      }
  }
  if (plan.conflicts.length) {
    io.err("Stopped, because:");
    for (const c of plan.conflicts) io.err("  - " + c);
    return 1;
  }

  // Hook decision: every installed agent with command hooks (Claude Code, Codex, Gemini CLI, Muse). One answer covers all.
  let wantHook = false;
  let wantCapture = false;
  // The hooks run inside the app, which does not see this shell's MONOMEM_HOME: name the database outright.
  const hookDb = primaryDbIfCustom(primaryDb, DB_PATH, opts) ?? (opts.home ? join(opts.home, "state.db") : undefined);
  const hosts = hookHosts(e).filter((h) => !!found.find((t) => t.id === h.client)?.present && (!opts.only || opts.only.includes(h.client)));
  /** Per host: the start-of-session hook alone, and the automatic memory plan (which includes it). */
  const hookPlans = new Map<HookHost, FileChange>();
  const capturePlans = new Map<HookHost, FileChange>();
  const capture = opts.capture ?? "ask";
  for (const h of hosts) {
    const who = h.label.replace(/ hook$/, "");
    if (opts.hook !== "no") {
      const ph = planHooks(e, opts, hookDb, { recall: true, capture: false }, h);
      if (ph.conflict) plan.conflicts.push(ph.conflict);
      else if (ph.already) plan.already.push(`${who}: the start-of-session hook is already installed`);
      else if (ph.change) {
        if (opts.hook === "yes") wantHook = true;
        hookPlans.set(h, ph.change);
      }
    }
    // Automatic memory builds on the start-of-session hook: with --no-hook it is only added when asked for by name (--capture).
    if (h.format !== "cursor" && capture !== "no" && !(capture === "ask" && opts.hook === "no")) {
      const pc = planHooks(e, opts, hookDb, { recall: opts.hook !== "no", capture: true }, h);
      if (pc.conflict) plan.conflicts.push(pc.conflict);
      else if (pc.already) plan.already.push(`${who}: the automatic memory hooks are already installed`);
      else if (pc.change && pc.change.lines.some((l) => l.startsWith("record what ") || l.startsWith(CAPTURE_REWRITE))) {
        if (capture === "yes") wantCapture = true;
        capturePlans.set(h, pc.change);
      }
    }
  }
  // Capture hooks of the old onememory-mcp package (or another npx version) are already installed: rewriting them is an
  // upgrade, not a new opt-in, so it happens without --capture (only --no-capture leaves them). Left alone they fail on
  // a newer database and capture silently stops.
  const upgradeHosts = new Set(hosts.filter((h) => planHooks(e, opts, hookDb, { recall: false, capture: true, upgradeOnly: true }, h).change));
  if (capture === "no") for (const h of upgradeHosts) plan.warnings.push(`${h.label.replace(/ hook$/, "")}: your automatic memory hooks still run the old onememory-mcp package (or another npx version), which may not open this database, so they may record nothing. Run  monomem setup --capture  to upgrade them`);
  const anyHook = hookPlans.size > 0;
  const hookReplacesOld = [...hookPlans.values()].some((c) => c.lines.some((l) => l.startsWith("replace the start-of-session hook")));
  const anyCapture = capturePlans.size > 0;
  // The apps that have no start-of-session hook yet (with --no-hook nothing was planned, so look). Without it an assistant
  // only sees your notes when it decides to search, which is the feature most people install Monomem for: say so at the end.
  const hookMissing = hosts.filter((h) => (opts.hook === "no" ? !!planHooks(e, opts, hookDb, { recall: true, capture: false }, h).change : hookPlans.has(h)));
  /** Owner decision (1.5.0, Q1): `--yes` adds the start-of-session hook for Claude Code; other apps' hooks still need --hook. */
  const yesSkips = new Set<HookHost>();
  const hookFor = (h: HookHost): boolean => wantHook && !yesSkips.has(h);
  const hookLines = (): void => {
    if (opts.terse) return;
    const names = (hs: HookHost[]): string => closeList(hs.map((h) => h.client));
    const missing = hookMissing.filter((h) => !hookFor(h));
    if (missing.length) io.out(`\nNot installed: start-of-session hook. Add it: monomem setup --hook (without it, ${names(missing)} only ${missing.length === 1 ? "sees" : "see"} your notes when it searches for them).`);
  };

  if (plan.changes.length === 0 && !anyHook && !anyCapture && !extra) {
    for (const a of plan.already) io.out(`  (already fine) ${a}`);
    for (const w of plan.warnings) io.out(`  (careful) ${w}`);
    io.out(plan.already.length ? "\nNothing to change: Monomem is already connected. To check it, run:  monomem check --setup" : "\nNothing was changed.");
    hookLines();
    return 0;
  }

  io.out("What I will do:");
  let n = 1;
  if (placement) io.out(`  ${n++}. Copy Monomem from ${placement.from} to ${placement.to}, its home on this computer (no admin rights needed), so your apps' settings name a folder that never moves. You can delete the downloaded folder afterwards`);
  if (pathStep) io.out(`  ${n++}. Add ${pathStep.dir} to ${pathStep.where}${pathStep.line ? `: the line  ${pathStep.line}` : ""}, so \`monomem\` works in any new terminal. monomem setup --undo takes out exactly that entry (--no-path leaves it out)`);
  if (shortcut) io.out(`  ${n++}. Add a "Monomem" entry to ${shortcut.where} that opens your notes in the browser (${shortcut.file}). monomem setup --undo and monomem uninstall remove it`);
  for (const c of plan.changes) for (const l of c.lines) io.out(`  ${l.startsWith("note:") ? "   " : `${n++}. ${c.label}: `}${l}`);
  // --yes asks nothing, so the hook it adds is a step like any other (Claude Code only, unless --hook: see the else branch below).
  if (opts.yes && opts.hook !== "no")
    for (const [h, c] of hookPlans) if (opts.hook === "yes" || h.client === "claude-code") for (const l of c.lines) io.out(`  ${n++}. ${c.label}: ${l}`);
  if (capture === "ask") for (const h of upgradeHosts) io.out(`  ${n++}. ${h.label.replace(/ hook$/, "")}: upgrade your existing automatic memory hooks from the old onememory-mcp package (or another npx version) to this Monomem, same place and settings. They are already installed; this is not a new hook`);
  for (const d of dbs) io.out(`  ${n++}. Database ${d}: ${describeSchema(Store.peekSchemaVersion(d), SCHEMA_VERSION)}`);
  if (!opts.noTestNote) io.out(`  ${n++}. Write a test note, read it back and delete it, so you know writing, reading and deleting all work (only that one note is deleted; no other note is touched)`);
  io.out(`  ${n++}. Run \`monomem check --setup\` and tell you how to check the connection in your assistant`);
  for (const a of plan.already) io.out(`  (already fine) ${a}`);
  for (const w of plan.warnings) io.out(`  (careful) ${w}`);
  io.out("");
  io.out("Before any file is changed, a copy is saved beside it (name ends in .monomem-backup-<time>). `monomem setup --undo` puts it back.");
  io.out(`Please close ${closeList([...plan.changes.map((c) => c.client), ...hosts.map((h) => h.client)])} first, so it does not overwrite the change while it runs.`);
  if (anyCapture && syncHooksUseSlowNpx(e, opts)) io.out("\n" + NPX_LATENCY_NOTE(e.version));
  io.out("");

  // With automatic memory offered, its plan (which includes the start-of-session hook) is the one shown.
  // --yes asks nothing: show only what it will really add (no capture; the start-of-session hook for Claude Code only).
  const yesCaptureOff = opts.yes && capture === "ask";
  const yesSkipsHook = (h: HookHost) => opts.yes && opts.hook === "ask" && h.client !== "claude-code";
  const optional = hosts.flatMap((h) => (yesCaptureOff ? undefined : capturePlans.get(h)) ?? (yesSkipsHook(h) ? undefined : hookPlans.get(h)) ?? []);
  const shown = [...plan.changes, ...optional];
  if (shown.length) {
    io.out("The exact change" + (shown.length > 1 ? "s" : "") + ":");
    for (const c of shown) {
      if (optional.includes(c)) io.out(opts.yes ? `  Added because of --yes (${c.lines.join("; ")}):` : `  Optional, only if you agree (${c.lines.join("; ")}):`);
      let after: string;
      try {
        after = applyFor(c.before ?? "", c.ops, c.format);
      } catch (err) {
        io.err(`I cannot make this edit safely (${(err as Error).message}). Nothing was changed.`);
        return 1;
      }
      for (const l of lineDiff(c.before ?? "", after, c.file)) io.out("  " + l);
      io.out("");
    }
  }

  if (opts.dryRun) {
    if (offeredRemoval) io.out("(The removal of the old entry above is only done if you say yes when you run setup for real.)");
    io.out("Dry run: nothing was changed. No file was written, and no database was created or upgraded.");
    if ((anyHook && !wantHook) || (anyCapture && !wantCapture)) io.out("(The hooks above are only added if you say yes to them, or pass --hook / --capture. With --yes the start-of-session hook for Claude Code is added too; --no-hook leaves it out.)");
    return 0;
  }
  if (plan.changes.length === 0 && !anyHook && !anyCapture && !extra) return 0;

  if (!opts.yes) {
    if (!io.interactive) {
      io.err(
        "This is not an interactive terminal, so I cannot ask. Re-run with --yes to go ahead (a backup is still made; for Claude Code this also adds the start-of-session hook, " +
          "so your assistant sees your notes when a session starts; add --no-hook to leave it out), or --dry-run to only look."
      );
      return 1;
    }
    const a = (await io.ask(plan.changes.length || extra ? "Go ahead with the changes above? Type y to continue, anything else cancels: " : "Install the hooks? Type y: ")).trim().toLowerCase();
    if (a !== "y" && a !== "yes") {
      io.out("Cancelled. Nothing was changed.");
      return 0;
    }
    if (offeredRemoval) {
      const r = (await io.ask("The old entry(ies) shown with - above sit beside your Monomem one. Remove them? Type y, or press Enter to cancel everything: ")).trim().toLowerCase();
      if (r !== "y" && r !== "yes") {
        io.out("Cancelled. Nothing was changed. Remove the old entry yourself, or run setup again and answer y.");
        return 0;
      }
    }
    if (anyHook && opts.hook === "ask") {
      const h = (await io.ask(`Also install the start-of-session hook (your assistant sees your recent notes when a session starts)${hookReplacesOld ? ". This REPLACES your old onememory-mcp hook with the current Monomem one" : ""}? Type y or n: `)).trim().toLowerCase();
      wantHook = h === "y" || h === "yes";
    }
    // Asked only after a yes to the start-of-session hook (or when it is already there): a no to that is a no to both.
    if (anyCapture && capture === "ask" && (wantHook || !anyHook)) {
      const c = (await io.ask("Also record what your assistant does in every project (files, commands, errors), stored only on this machine? Type y or n: ")).trim().toLowerCase();
      wantCapture = c === "y" || c === "yes";
    }
  } else {
    // --yes adds the start-of-session hook for Claude Code (owner decision, 1.5.0): without it "remember" only works when the
    // assistant thinks to search. The other apps' hooks still need --hook, and --no-hook leaves every one out.
    if (anyHook && opts.hook === "ask") {
      for (const h of hookPlans.keys()) if (h.client !== "claude-code") yesSkips.add(h);
      wantHook = yesSkips.size < hookPlans.size;
    }
    if (anyCapture && capture === "ask") wantCapture = false; // ... or --capture
  }

  const dbsBefore = dbs.map((d) => ({ path: d, before: Store.peekSchemaVersion(d) }));
  const migratedLegacy = plan.changes.some((c) => c.inverse.some((o) => o.op === "rename"));
  // 1. The database first: if it cannot be opened, no config is touched.
  const storeErr: string[] = [];
  {
    for (const d of dbs) {
      try {
        const s = new Store(d);
        try {
          if (!opts.noTestNote) {
            // A note an earlier installer left behind is the person's now (they may have pinned it): setup only ever
            // deletes the one note it writes below, by its id. The old ones are named, never touched.
            const old = s.list({ limit: 50, withTags: ["setup-check"] }).notes;
            if (old.length) io.out(`Database ${d}: an earlier installer left ${old.map((n) => `#${n.id} "${n.title}"`).join(", ")}; I left ${old.length === 1 ? "it" : "them"} as ${old.length === 1 ? "it is" : "they are"} (archive with  monomem forget <id>  if you do not want ${old.length === 1 ? "it" : "them"}).`);
            // A store with no notes at all checks in a scratch copy beside it (same folder, same SQLite), so the person's
            // first note is #1 and not #2: ids are never reused, and a deleted #1 leaves change-log and sync records behind.
            const fresh = s.list({ limit: 1, includeArchived: true, includeSuperseded: true, includeDistrusted: true }).total === 0;
            const scratch = fresh ? join(dirname(d), `.setup-check-${randomBytes(4).toString("hex")}.db`) : "";
            const t = fresh ? new Store(scratch) : s;
            try {
              const note = t.create({
                title: "Monomem is connected",
                body: "This note was written by `monomem setup` to check that writing and reading work. You can delete it any time.",
                tags: ["setup-check"],
                source: "monomem setup",
              });
              const back = t.read(note.id); // gate-ok: setup reads back the test note it wrote a moment ago
              if (!back || back.title !== note.title || back.body !== note.body) throw new Error("the test note was written but did not read back the same");
              // Then remove it, so a brand-new store starts empty. Leaving it
              // behind made the installer's own note a permanent memory (1 of
              // the 13 notes in the maintainer's own store), and it was the
              // first thing a user ever searched for. Deleting it also proves
              // one more operation works than the old check did.
              if (!t.delete(note.id)) throw new Error("the test note was written and read back, but could not be deleted");
              io.out(`Database ${d}: test note written, read back and cleaned up${fresh ? " (in a scratch copy beside it, so your first note is #1)" : ""}.`);
            } finally {
              if (fresh) {
                t.close();
                for (const f of [scratch, `${scratch}-wal`, `${scratch}-shm`]) rmSync(f, { force: true });
              }
            }
          } else io.out(`Database ${d}: opens fine.`);
        } finally {
          s.close();
        }
      } catch (err) {
        storeErr.push(`${d}: ${(err as Error).message}`);
      }
    }
  }
  if (storeErr.length) {
    io.err("The database could not be opened, so I changed NO configuration:");
    for (const m of storeErr) io.err("  " + m);
    return 1;
  }

  // 1b. The standalone download moves into its home before any setting names that home.
  if (placement) {
    try {
      (await import("./install.js")).copyToInstall(placement.from, placement.to);
      io.out(`Copied Monomem to ${placement.to}.`);
    } catch (err) {
      io.err(`Could not copy Monomem to ${placement.to} (${(err as Error).message}), so I changed NO configuration.`);
      return 1;
    }
  }

  // 2. Configuration files.
  const written: WrittenChange[] = [];
  // Each hook file: automatic memory (with the start-of-session hook when that was wanted too), else the hook alone.
  const hookChanges = hosts.flatMap((h) => {
    const c = wantCapture
      ? planHooks(e, opts, hookDb, { recall: hookFor(h) || (opts.hook !== "no" && !hookPlans.has(h)), capture: true }, h).change
      : capture !== "no" && upgradeHosts.has(h)
        ? planHooks(e, opts, hookDb, { recall: hookFor(h), capture: true, upgradeOnly: true }, h).change
        : hookFor(h) ? hookPlans.get(h) : null;
    return c ? [c] : [];
  });
  const toWrite = [...plan.changes, ...hookChanges];
  try {
    for (const c of toWrite) {
      const w = writeChange(e, c);
      if (w) {
        written.push(w);
        io.out(`${c.label}: updated ${c.file}${w.backup ? `\n    backup: ${w.backup}` : " (new file)"}`);
      } else io.out(`${c.label}: ${c.file} already had it, unchanged`);
    }
  } catch (err) {
    io.err(`Stopped: ${(err as Error).message}`);
    if (written.length) {
      const all = readHistory(e);
      all.push({ id: stamp(e.now()), at: e.now().toISOString(), version: e.version, changes: written, dbs: dbsBefore, migratedLegacy });
      saveHistory(e, all);
      io.err("What was already written can be undone with: monomem setup --undo");
    }
    return 1;
  }
  // The Start menu / Applications entry: recorded like a file setup created, so --undo and uninstall remove it.
  const saved = [...written];
  if (shortcut) {
    try {
      const afterSha = (await import("./install.js")).createShortcut(shortcut, e.platform);
      saved.push({ client: "shortcut", file: shortcut.file, real: shortcut.file, backup: null, createdFile: true, afterSha, inverse: [], label: `${shortcut.where} entry`, ...(shortcut.createdDir ? { createdDir: shortcut.createdDir } : {}) });
      io.out(`Added "Monomem" to ${shortcut.where}: ${shortcut.file}`);
    } catch (err) {
      io.err(`Could not add the ${shortcut.where} entry (${(err as Error).message}). Everything else is done; open your notes with:  monomem open`);
    }
  }
  let pathAdded: PathEntry | undefined;
  if (pathStep) {
    try {
      pathAdded = addToPath(pathStep, pathStep.kind === "registry" ? (e.userPath ?? windowsUserPath()) : undefined);
      io.out(`Added ${pathStep.dir} to ${pathStep.where}. Open a new terminal to use \`monomem\` there.`);
    } catch (err) {
      io.err(`Could not add ${pathStep.dir} to ${pathStep.where} (${(err as Error).message}). Everything else is done.`);
    }
  } else if (pathSkipped) io.out(`Not added to PATH (--yes leaves it out). To add ${pathSkipped.dir}: monomem setup --yes --path`);
  if (saved.length || pathAdded) {
    const all = readHistory(e);
    all.push({ id: stamp(e.now()), at: e.now().toISOString(), version: e.version, changes: saved, dbs: dbsBefore, migratedLegacy, ...(pathAdded ? { path: pathAdded } : {}) });
    saveHistory(e, all);
  }
  {
    const added = hookMissing.filter(hookFor);
    if (added.length && opts.yes && opts.hook === "ask") {
      io.out(
        `Added: the start-of-session hook for ${closeList(added.map((h) => h.client))}, so your assistant sees your recent notes when a session starts. ` +
          "To leave it out next time: monomem setup --yes --no-hook. To take back this whole setup run, the hook included: monomem setup --undo"
      );
    }
  }

  // Remember a no to the Claude Code hook (or clear it after a yes), so `monomem health` reports "you chose no" as info, not a warning.
  const claudeHost = hosts.find((h) => h.client === "claude-code");
  if (claudeHost) {
    const marker = join(dirname(DB_PATH), HOOKS_DECLINED_FILE); // the standard data folder, never an old install's
    try {
      if (hookFor(claudeHost) || wantCapture || (capture !== "no" && upgradeHosts.has(claudeHost))) rmSync(marker, { force: true });
      else if (hookPlans.has(claudeHost) || capturePlans.has(claudeHost)) {
        privateDir(dirname(marker));
        writeFileSync(marker, "The Claude Code hook was declined when setup ran. Run monomem setup --hook to add it.\n");
      }
    } catch {
      /* best effort: only health's wording depends on it */
    }
  }

  if (!opts.dryRun) {
    const lock = (await import("./setup/lock-data-folder.js")).lockDataFolder(e, dataHome(e));
    if (lock) io.out(lock);
  }

  // 3. Doctor.
  if (!opts.noDoctor) {
    io.out("\nmonomem check --setup:");
    const env = { ...e.env };
    if (primaryDb !== DB_PATH) env.MONOMEM_DB_PATH = primaryDb;
    const self = selfCommand(["doctor"], selfOf(e));
    const r = spawnSync(self.command, self.args, { env, encoding: "utf8", timeout: 60_000 });
    const lines = `${r.stdout ?? ""}${r.stderr ?? ""}`.split("\n").filter((l) => l.trim());
    if (opts.verbose) for (const l of lines) io.out("  " + l);
    else {
      // Default: one count line plus the lines that need a look (warn / fail) and the verdict. --verbose prints all of them.
      io.out(`  ${lines.filter((l) => /^\s*\[ok\]/.test(l)).length} checks passed.`);
      for (const l of lines) if (/^\s*\[(warn|fail)\]/.test(l) || /^\s*Verdict:/.test(l)) io.out("  " + l);
      io.out("  Every line of the check: monomem setup --verbose, or monomem check --setup.");
    }
  }

  // 4. Re-check after a moment: a running Claude Code may rewrite its file from an older copy in memory.
  sleepSync(1200);
  const missing: string[] = [];
  for (const w of written) {
    try {
      const cur = readFileSync(w.real, "utf8");
      if (!toWrite.filter((x) => x.file === w.file).every((c) => appliedFor(cur, c.ops, c.format))) missing.push(w.file);
    } catch {
      missing.push(w.file);
    }
  }
  if (missing.length) {
    io.err(`\nWarning: ${missing.join(", ")} was changed by another program just after I wrote it, and the Monomem entry is gone. Close the assistant that owns that file completely, then run setup again.`);
    return 1;
  }
  // The last thing setup says is the only thing most people will act on, so
  // spend it proving the ONE claim this product makes: a fact told to one
  // assistant is known by another. It used to end by asking the user to search
  // for the note the installer had just written about the installer -- proof
  // that Monomem could talk to itself, in the slot where attention peaks.
  if (opts.terse) {
    // `monomem connect` prints its own closing lines.
    io.out(`\nWritten. Restart ${written.length === 1 ? "that app" : "those apps"} so ${written.length === 1 ? "it picks" : "they pick"} up the change. To go back: monomem setup --undo`);
    return 0;
  }
  const proof = proofPair(written);
  io.out("\nDone. Restart any assistant that was open, so it picks up the new entry.");
  io.out("  Check it loaded: type  /mcp  (or your tool's equivalent) and look for  monomem  connected.");
  if (proof) {
    io.out(`\nOne memory, ${proof.sameVendor ? "two assistants" : "two companies' assistants"}. Thirty seconds to see it:`);
    io.out(`  1. In ${proof.a}, say:   Save to Monomem: my staging server is on port 8443.`);
    io.out(`  2. In ${proof.b}, ask:   What port is my staging server on?`);
    // Never assert what the other assistant WILL say: it searches memory only
    // if it decides to, and some hosts have no session-start hook at all. An
    // installer that over-promises in its last line is worse than one that
    // under-promises, so give the recovery instead of a guarantee.
    io.out(`\n  ${proof.b} was never told, and nothing left this machine. If it says it does not know,`);
    io.out("  ask it to search your memory — some assistants only look when you ask.");
    io.out("\n  Then ask either one:   Who wrote that note, and when?");
    io.out("  Every memory names the assistant that wrote it, so when two agents disagree you can see");
    io.out("  which one to believe.");
  } else {
    io.out("\nNow prove it (about 30 seconds):");
    io.out("  1. Say:   Save to Monomem: my staging server is on port 8443.");
    io.out("  2. Start a brand-new chat and ask:   What port is my staging server on?");
    io.out("\n  The new chat was never told, so an answer of 8443 came from your memory. Wire up a second assistant with `monomem setup` and the same memory follows you there.");
  }
  // "Save to Monomem", never "Remember": Claude Code files a "remember ..." request in its own auto memory, and the
  // proof would then pass without Monomem.
  io.out('\n  Why "Save to Monomem" and not just "remember": some assistants, Claude Code among them, keep a memory of');
  io.out("  their own, and a plain \"remember\" can land there instead, where your other apps cannot see it.");
  await (await import("./claude-refresh.js")).offerClaudeMemoryImport(e, io, !!opts.yes, primaryDb);
  await offerClaudeMemPreview(e, io, opts, primaryDb);
  await offerServerMemoryPreview(e, io, opts, primaryDb);
  await (await import("./cli/commit-trail.js")).offerCommitTrail(e, io, opts); // PLAN I: per repository, asks first
  io.out("\nIf monomem is missing or red: docs/live-claude-code.md has the fixes. To go back: monomem setup --undo");
  hookLines();
  return 0;
}

/** The clients whose config names the official `@modelcontextprotocol/server-memory` server (a plain-text look; nothing is parsed or changed). */
export function clientsUsingServerMemory(e: SetupEnv): string[] {
  const out: string[] = [];
  for (const t of detectClients(e)) {
    if (!t.exists || t.id === "project") continue;
    try {
      if (readFileSync(t.file, "utf8").includes("@modelcontextprotocol/server-memory")) out.push(t.label);
    } catch {
      /* unreadable: skip */
    }
  }
  return out;
}

/** If an app already runs the official server-memory server, offer (default No) a DRY RUN import of its graph. */
async function offerServerMemoryPreview(e: SetupEnv, io: SetupIO, opts: SetupOptions, db: string): Promise<void> {
  const who = clientsUsingServerMemory(e);
  if (!who.length) return;
  const cmd = "monomem import --from mcp-memory --dry-run";
  if (!io.interactive || opts.yes) {
    io.out(`\nI found the server-memory server in ${who.join(", ")}. To preview bringing its notes over (nothing is written): ${cmd}`);
    return;
  }
  const a = (await io.ask(`\nI found the server-memory server in ${who.join(", ")}. Preview what importing its notes would do? Nothing leaves this computer and nothing is written. Type y, or press Enter to skip: `)).trim().toLowerCase();
  if (a !== "y" && a !== "yes") return;
  const { runForeignImport } = await import("./foreign-import.js");
  await runForeignImport(e, io, { from: "mcp-memory", dryRun: true, yes: false, dbPath: db });
}

/** If a claude-mem database is here, offer a DRY RUN import (never the real one). The importer opens it read-only, so nothing leaves this computer. */
async function offerClaudeMemPreview(e: SetupEnv, io: SetupIO, opts: SetupOptions, db: string): Promise<void> {
  const { defaultPath, runForeignImport } = await import("./foreign-import.js");
  const file = defaultPath("claude-mem", e);
  if (!existsSync(file)) return;
  if (!io.interactive || opts.yes) {
    io.out(`\nI found a claude-mem database (${file}). To preview bringing it over (nothing is written): monomem import --from claude-mem --dry-run`);
    return;
  }
  const a = (await io.ask(`\nI found a claude-mem database (${file}). Preview what importing it would do? Nothing leaves this computer and nothing is written. Type y, or press Enter to skip: `)).trim().toLowerCase();
  if (a !== "y" && a !== "yes") return;
  await runForeignImport(e, io, { from: "claude-mem", dryRun: true, yes: false, dbPath: db });
}

/**
 * Two configured clients to demonstrate cross-assistant recall with, preferring
 * two different vendors so the claim in the closing message is literally true.
 * Returns undefined when only one real client was wired (then there is no
 * cross-assistant claim to make, and setup must not pretend otherwise).
 */
export function proofPair(written: { client: string; label: string }[]): { a: string; b: string; sameVendor: boolean } | undefined {
  const vendorOf = (id: string): string =>
    id.startsWith("claude") ? "anthropic" : id === "codex" ? "openai" : id.startsWith("gemini") ? "google" : id;
  // `project` is a file in this folder, not an assistant someone can open.
  const seen = new Map<string, { client: string; label: string }>();
  for (const w of written) {
    if (w.client === "project") continue;
    if (!seen.has(w.client)) seen.set(w.client, w);
  }
  const clients = [...seen.values()];
  if (clients.length < 2) return undefined;
  for (const a of clients) {
    const b = clients.find((c) => vendorOf(c.client) !== vendorOf(a.client));
    if (b) return { a: a.label, b: b.label, sameVendor: false };
  }
  return { a: clients[0].label, b: clients[1].label, sameVendor: true };
}

function primaryDbIfCustom(primary: string, std: string, opts: SetupOptions): string | undefined {
  return opts.db || resolve(primary) !== resolve(std) ? primary : undefined;
}

/** Backups left by setup next to a config file (for tests and `doctor`). */
export function listBackups(file: string): string[] {
  const dir = dirname(file);
  const base = basename(file) + ".monomem-backup-";
  try {
    return readdirSync(dir).filter((f) => f.startsWith(base)).map((f) => join(dir, f));
  } catch {
    return [];
  }
}

export { getMember, findServers, serversKey, safeParseEntry, readTomlEntry };
