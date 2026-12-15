// Upgrades just work. Each app's settings name one exact Monomem (npx monomem@X.Y.Z, or a cli.js path), and a newer Monomem
// upgrades the database the first time it opens it. A schema upgrade is one-way, so the older copy an app still launches
// can no longer read the file and the app gets no memory until setup is run again. Instead: every Monomem that runs records
// how to launch itself in <data>/installs.json, and an older copy started by an app (mcp, hook, recall) that finds the
// database newer than it can read hands the call to the newest recorded copy that can, with the same arguments, stdin,
// stdout and exit code. One line on stderr says so and how to make it permanent (monomem setup).
// For an exact, reproducible install: `monomem setup --pin` turns the hand-off off for every app on this data folder; an
// older copy then refuses the newer database as before.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";

export const INSTALLS_FILE = "installs.json";
/** Commands an app starts on its own (its MCP entry and its hooks): the only ones that hand off. */
export const APP_LAUNCHED: readonly string[] = ["mcp", "mcp:stdio", "hook", "recall"];
/** Set on the copy that was handed a call, so it can never hand it on again (no loop between two copies). */
export const HANDED_OFF_ENV = "MONOMEM_HANDED_OFF";
const KEEP = 5;

export interface Install {
  version: string;
  /** The database schema this copy reads and writes. */
  schema: number;
  /** How to start it: program and leading arguments (node + cli.js, or the executable alone). */
  command: string;
  args: string[];
  at: string;
}
export interface InstallsFile {
  installs: Install[];
  /** Set by `monomem setup --pin`: no copy hands a call to another one. */
  pinned?: string;
}

/** -1, 0 or 1 by the numeric x.y.z parts (a pre-release suffix is ignored). */
export function compareVersions(a: string, b: string): number {
  const p = (v: string): number[] => v.split("-")[0].split(".").map((x) => Number.parseInt(x, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  return 0;
}

/** The file's content; an empty list when it is missing or unreadable (a damaged file is simply rewritten later). */
export function readInstalls(dataDir: string): InstallsFile {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, INSTALLS_FILE), "utf8")) as Partial<InstallsFile>;
    const installs = Array.isArray(j.installs)
      ? j.installs.filter((i): i is Install => !!i && typeof i.version === "string" && typeof i.schema === "number" && typeof i.command === "string" && Array.isArray(i.args) && i.args.every((a) => typeof a === "string"))
      : [];
    return { installs, ...(typeof j.pinned === "string" && j.pinned ? { pinned: j.pinned } : {}) };
  } catch {
    return { installs: [] };
  }
}

function writeInstalls(dataDir: string, f: InstallsFile): void {
  const file = join(dataDir, INSTALLS_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(f, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

/** Is this copy already recorded exactly so? (The cheap check every command makes before loading anything.) */
export function isRecorded(f: InstallsFile, version: string, launch: { command: string; args: string[] }): boolean {
  return f.installs.some((i) => i.version === version && i.command === launch.command && i.args.join("\0") === launch.args.join("\0"));
}

/**
 * Record (or refresh) this copy in the data folder's list: one entry per version, the newest KEEP versions kept. Writes
 * only into a data folder that already exists, and only when something changed. Never throws.
 */
export function recordInstall(dataDir: string, me: Omit<Install, "at">, now = new Date()): boolean {
  try {
    if (!existsSync(dataDir)) return false;
    const f = readInstalls(dataDir);
    if (isRecorded(f, me.version, me) && f.installs.find((i) => i.version === me.version)?.schema === me.schema) return false;
    const rest = f.installs.filter((i) => i.version !== me.version);
    const installs = [...rest, { ...me, at: now.toISOString() }].sort((a, b) => compareVersions(b.version, a.version)).slice(0, KEEP);
    writeInstalls(dataDir, { ...f, installs });
    return true;
  } catch {
    return false; // a read-only folder or a race with another copy: the next run tries again
  }
}

/** `monomem setup --pin` / `--no-pin`: keep every app on exactly the version it names (no hand-off), or allow it again. */
export function setPinned(dataDir: string, version: string | null): void {
  const f = readInstalls(dataDir);
  const next: InstallsFile = { installs: f.installs, ...(version ? { pinned: version } : {}) };
  writeInstalls(dataDir, next);
}

/**
 * May this process run (or trust) the file at p? An absolute path to a regular file that only this user (or root) can
 * change: owned by this user or root, not writable by others, nor by a group other than this user's own; a file's folder
 * likewise. A hand-off runs whatever installs.json names, so an entry that anyone else could have written or replaced
 * (a shared or foreign-owned data folder, root started with another user's HOME, a script in /tmp) is never run.
 * Windows has no POSIX owner or mode bits here: only the absolute-path and regular-file checks apply.
 */
export function ownedByMe(p: string, file = true): boolean {
  return whyUnsafe(p, file) === null;
}

/** Why `p` may not be used for a hand-off (one plain phrase), or null when it may. */
export function whyUnsafe(p: string, file = true): string | null {
  if (!isAbsolute(p)) return `${p} is not an absolute path`;
  try {
    const real = realpathSync(p);
    if (file ? !statSync(real).isFile() : !statSync(real).isDirectory()) return `${p} is not a ${file ? "file" : "folder"}`;
    const uid = process.getuid?.();
    if (uid === undefined) return null;
    const gid = process.getgid?.();
    for (const q of file ? [real, dirname(real)] : [real]) {
      const st = statSync(q);
      if (st.uid !== uid && st.uid !== 0) return `${q} belongs to another user`;
      if (st.mode & 0o002) return `${q} can be changed by any user`;
      if (st.mode & 0o020 && st.gid !== gid && st.gid !== 0) return `${q} can be changed by group ${st.gid}`;
    }
    return null;
  } catch {
    return `${p} could not be read`;
  }
}

/** An entry this copy would ever launch: an absolute program and at most one absolute script (node + cli.js, or the executable). */
export function launchableEntry(i: Install, safe: (p: string) => boolean = ownedByMe): boolean {
  if (i.args.length > 1) return false;
  if (i.args.length === 1 && !/\.[cm]?js$/i.test(i.args[0])) return false;
  // The program is a Node runtime (with the script) or Monomem's own executable (alone), by name: never a shell.
  if (!isAbsolute(i.command) || !(i.args.length === 1 ? NODE_RUNTIME_NAME : OWN_EXE_NAME).test(basename(i.command))) return false;
  // Monomem's own files must be this user's alone. The Node runtime is the one this user already runs everything with:
  // a preinstalled Node (CI images, system packages) is often owned or writable by others, and refusing it would refuse
  // every upgrade there while protecting nothing node does not already expose. It must still be a real file.
  const runtimeOk = (p: string): boolean => (safe === ownedByMe ? isRegularFile(p) : safe(p));
  return i.args.length === 1 ? runtimeOk(i.command) && isAbsolute(i.args[0]) && safe(i.args[0]) : safe(i.command);
}
const NODE_RUNTIME_NAME = /^(node|nodejs)(\.exe)?$/i;
const OWN_EXE_NAME = /^monomem[\w.-]*?(\.exe)?$/i;
function isRegularFile(p: string): boolean {
  try {
    return statSync(realpathSync(p)).isFile();
  } catch {
    return false;
  }
}

/** The copy to hand a call to: the newest recorded one, newer than this, that reads the on-disk schema and is still there. */
export function handOffTarget(f: InstallsFile, onDisk: number | null, mine: { version: string; schema: number }, safe: (p: string) => boolean = ownedByMe): Install | null {
  if (f.pinned || onDisk === null || onDisk <= mine.schema) return null;
  const launchable = (i: Install): boolean => launchableEntry(i, safe);
  return f.installs.filter((i) => compareVersions(i.version, mine.version) > 0 && i.schema >= onDisk && launchable(i)).sort((a, b) => compareVersions(b.version, a.version))[0] ?? null;
}

/** The one stderr line when a call is handed on. */
export function handOffLine(mine: string, to: string): string {
  return `monomem ${mine}: Monomem ${to} upgraded the memory database, so this call runs on ${to}. To point this app at ${to} for good, run: monomem setup`;
}

/** The one stderr line when the database is newer and no copy that reads it can be found. */
export function noNewerCopyLine(mine: string, onDisk: number, schema: number, pinned?: string): string {
  return pinned
    ? `Error: monomem ${mine} cannot read this memory database (it was upgraded to v${onDisk}; ${mine} reads v${schema}), and setup --pin keeps every app on ${pinned}. Fix: run setup with the newer version (npx -y monomem@latest setup), or put back the copy made before the upgrade (docs/upgrading.md).`
    : `Error: monomem ${mine} cannot read this memory database (a newer Monomem upgraded it to v${onDisk}; ${mine} reads v${schema}) and no newer copy was found on this computer. Fix: run  npx -y monomem@latest setup  (or monomem setup with the newer install), then restart this app.`;
}

/**
 * For an app-launched command: when the database on disk is newer than this copy reads, run the newest recorded copy
 * that reads it instead and return its exit code; null when this copy should go on itself. Cheap when nothing is newer:
 * one small file read, and the database is only peeked at when a newer copy is recorded.
 */
export async function handOffIfNewer(o: { dataDir: string; dbPath: string; version: string; argv: string[]; env?: NodeJS.ProcessEnv }): Promise<number | null> {
  const env = o.env ?? process.env;
  if (env[HANDED_OFF_ENV]) return null;
  // The list itself must be this user's: in a data folder someone else can write, it names nothing to run.
  const f = ownedByMe(o.dataDir, false) && ownedByMe(join(o.dataDir, INSTALLS_FILE)) ? readInstalls(o.dataDir) : { installs: [] };
  if (!f.installs.some((i) => compareVersions(i.version, o.version) > 0)) return null;
  const { Store, SCHEMA_VERSION } = await import("./store.js");
  const onDisk = Store.peekSchemaVersion(o.dbPath);
  if (onDisk === null || onDisk <= SCHEMA_VERSION) return null;
  const target = handOffTarget(f, onDisk, { version: o.version, schema: SCHEMA_VERSION });
  if (!target) {
    // A newer copy may be recorded but refused as unsafe: say why, so the person can fix the folder instead of guessing.
    const skipped = f.pinned ? [] : f.installs.filter((i) => compareVersions(i.version, o.version) > 0 && i.schema >= onDisk).flatMap((i) => [i.command, ...i.args].map((q) => whyUnsafe(q)).filter((w): w is string => w !== null));
    console.error(noNewerCopyLine(o.version, onDisk, SCHEMA_VERSION, f.pinned) + (skipped.length ? ` (A newer copy is recorded but was not started: ${skipped[0]}.)` : ""));
    return null; // this copy goes on and refuses the file as before (the session-start hook tells the agent too)
  }
  console.error(handOffLine(o.version, target.version));
  return await new Promise<number>((resolve) => {
    const child = spawn(target.command, [...target.args, ...o.argv], { stdio: "inherit", env: { ...env, [HANDED_OFF_ENV]: o.version }, windowsHide: true });
    const pass = (sig: NodeJS.Signals): void => void child.kill(sig);
    for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, pass);
    child.on("error", (e) => {
      console.error(`Error: could not start Monomem ${target.version} (${e.message}). Fix: run monomem setup, then restart this app.`);
      resolve(1);
    });
    child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/**
 * cli.ts calls this before any command runs: an app-launched command hands its call to a newer copy when the database is
 * newer than this copy reads (returns that copy's exit code), and every command records how to start this copy (null).
 */
export async function upgradeGate(cmd: string, argv: string[] = process.argv): Promise<number | null> {
  if (["help", "--help", "-h", "bench", "demo", "snippet"].includes(cmd)) return null;
  const { DATA_DIR, DB_PATH, PACKAGE_VERSION } = await import("./config.js");
  if (APP_LAUNCHED.includes(cmd)) {
    const at = argv.indexOf("--db");
    const code = await handOffIfNewer({ dataDir: DATA_DIR, dbPath: at > 2 && argv[at + 1] ? argv[at + 1] : DB_PATH, version: PACKAGE_VERSION, argv: argv.slice(2) });
    if (code !== null) return code;
  }
  const launch = (await import("./self.js")).selfCommand([]);
  // Only once a database exists: a first `check` on a fresh install must leave nothing behind (review 2026-12-15).
  if (existsSync(DB_PATH) && !isRecorded(readInstalls(DATA_DIR), PACKAGE_VERSION, launch)) recordInstall(DATA_DIR, { version: PACKAGE_VERSION, schema: (await import("./store.js")).SCHEMA_VERSION, ...launch });
  return null;
}
