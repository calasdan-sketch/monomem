// The daily plain copy: the notes as Markdown files in <data>/backups/plain-notes, beside the SQLite backups, so a person can
// read them with any text editor when Monomem is not there. Opt-in: `monomem backup --plain on`, the dashboard's Settings
// switch, or MONOMEM_PLAIN_COPY=on. Off by default, because a plain file can be read by anything that can read the folder.
//
// One folder, always the newest copy (no dated history: state.db in the dated backups is that): once a day a file whose note
// changed is rewritten, and the file of a note that was forgotten, deleted, replaced or hidden is removed. It is one-way.
// Unlike exportMarkdown (sync.ts) it never touches the sync merge bases, so running it cannot change what a sync does.
//
// Left out: notes labelled above the ceiling (default: private notes stay out; MONOMEM_EXPORT_MAX_SENSITIVITY can only make it
// stricter), notes of distrusted writers, replaced notes, captured session rows, archived (forgotten) notes. Held writes are not
// notes yet, so they are never in it. A note from outside content nobody confirmed is marked `unconfirmed: true`. With at-rest
// encryption on nothing is written until a person agrees at a terminal.
//
// Every file ends its front matter with `copy_hash`, a hash of the rest of the file. That line is how a file is known to be ours
// and unchanged, so no list of files has to be kept (and none can go stale after a crash). A file without it is yours and is never
// touched. A file changed by hand, and the file of a note this database never had (it was reset, lost or restored from an older
// backup: the file may be the only copy left), is moved to .kept/ and never overwritten or deleted.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { NoteRecord, Store } from "./store.js";
import { backupsDir } from "./backup-schedule.js";
import { encryptionEnabled } from "./crypto.js";
import { privateDir } from "./private-dir.js";
import { plainCopyOn } from "./prompt/switches.js";
import { audit } from "./security.js";
import { WITHHELD_TITLE } from "./store/seal.js";
import { DEFAULT_SENSITIVITY, parseSensitivity, sensitivityRank, sensitivityVisible, SENSITIVITY_HELP, type Sensitivity } from "./sensitivity.js";
import { lf } from "./sync-hash.js";
import { assertInsideRoot, listNoteFiles, noteFileName, notePath, parseNoteFile, refuseSymlinks, renderNoteFile, safeRead, safeWrite, SAFE_WRITE_TEMP } from "./sync.js";
import { readPlainCopyStatus, readUiSettings, writePlainCopyStatus, type PlainCopyStatus } from "./ui/settings.js";

export const plainCopyDir = (dbPath: string): string => join(backupsDir(dbPath), "plain-notes");
const KEPT = ".kept";
/** Most milliseconds of work between two yields to the event loop: the copy runs in the process that serves your apps. */
const YIELD_MS = 10;
const PAGE = 50;

export const ENCRYPTED_REFUSAL =
  "your notes are encrypted, and plain files would hold them readable. To allow it anyway, run  monomem backup --plain on  in a terminal; to stop asking for plain files, run  monomem backup --plain off --delete";

/** The highest label that goes into the copy: the saved one, or MONOMEM_EXPORT_MAX_SENSITIVITY when that is stricter. */
export function plainCopyCeiling(env: NodeJS.ProcessEnv, dataDir: string): Sensitivity {
  const saved = readUiSettings(dataDir).plain_copy_max;
  const raw = (env.MONOMEM_EXPORT_MAX_SENSITIVITY ?? "").trim();
  if (!raw) return saved;
  const fromEnv = parseSensitivity(raw);
  if (!fromEnv) throw new Error(`MONOMEM_EXPORT_MAX_SENSITIVITY must be ${SENSITIVITY_HELP} (got ${JSON.stringify(raw)}); no plain copy was made`);
  return sensitivityRank(fromEnv) < sensitivityRank(saved) ? fromEnv : saved;
}

/** Are the notes sealed at rest (a key exists, or sealed bodies whose key is missing)? */
export const notesSealed = (store: Store, dbPath: string): boolean => encryptionEnabled(dirname(dbPath)) || store.encryptedCount() > 0;

/** Why a note stays out of the copy, or null when it goes in. (Hidden writers are filtered per page.) */
function leftOut(n: NoteRecord, ceiling: Sensitivity): string | null {
  if (n.archived_at) return "forgotten";
  if (n.kind && n.kind !== "note") return "captured";
  if (n.status === "superseded") return "replaced";
  return sensitivityVisible(n.sensitivity ?? DEFAULT_SENSITIVITY, ceiling) ? null : "above_label";
}

// ---- one copy at a time, across processes ----------------------------------------------------------------------------------
// A lock folder (mkdir is atomic) holding a random token. The holder touches it every few seconds; one nobody touched for
// LOCK_STALE_MS belonged to a killed process and is taken over. A holder that finds another token (it slept too long) stops.
const LOCK_BEAT_MS = 5_000;
const LOCK_STALE_MS = 2 * 60_000;
interface Lock {
  /** Keep the lock alive; throws when another process took it over. */
  beat: () => void;
  release: () => void;
}
function acquireLock(dbPath: string): Lock | null {
  const dir = join(backupsDir(dbPath), ".plain-lock");
  const token = randomBytes(8).toString("hex");
  const owner = join(dir, "owner");
  const mine = (): boolean => {
    try {
      return readFileSync(owner, "utf8") === token;
    } catch {
      return false;
    }
  };
  privateDir(backupsDir(dbPath));
  for (let i = 0; ; i++) {
    try {
      mkdirSync(dir, { mode: 0o700 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (i > 0 || Math.abs(Date.now() - statSync(dir).mtimeMs) < LOCK_STALE_MS) return null;
        renameSync(dir, `${dir}.${token}`); // one of several takers wins the rename
        rmSync(`${dir}.${token}`, { recursive: true, force: true });
      } catch {
        return null;
      }
    }
  }
  try {
    writeFileSync(owner, token, { mode: 0o600 });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true }); // a full disk: do not hold everyone up for two minutes
    throw e;
  }
  let last = Date.now();
  // Shutdown is store.close() then process.exit(): `finally` blocks do not run, this does.
  const release = (): void => {
    process.off("exit", release);
    if (mine()) rmSync(dir, { recursive: true, force: true });
  };
  process.once("exit", release);
  return {
    release,
    beat: () => {
      if (Date.now() - last < LOCK_BEAT_MS) return;
      last = Date.now();
      if (!mine()) throw new Error("another Monomem process took over the plain copy");
      utimesSync(dir, new Date(), new Date());
    },
  };
}

const HASH_LINE = /\ncopy_hash: "([0-9a-f]{16})"(?=\n---\n)/;
const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
/** The first "---" line that ends the front matter (its values are JSON, so none of them can hold a line break). */
const frontEnd = (t: string): number => (t.startsWith("---\n") ? t.indexOf("\n---\n", 3) : -1);
function sealFile(text: string): string {
  const end = frontEnd(text);
  return `${text.slice(0, end)}\ncopy_hash: "${hashOf(text)}"${text.slice(end)}`;
}
/** "ours": exactly as Monomem wrote it. "edited": ours, changed since. "foreign": no copy_hash, so not from this copy. Line ends do not count (git may change them). */
function fileState(raw: string): "ours" | "edited" | "foreign" {
  const t = lf(raw);
  const end = frontEnd(t);
  const m = end < 0 ? null : HASH_LINE.exec(t.slice(0, end + 5));
  if (!m) return /^copy_hash:/m.test(end < 0 ? t.slice(0, 5000) : t.slice(0, end)) ? "edited" : "foreign";
  return hashOf(t.slice(0, m.index) + t.slice(m.index + m[0].length)) === m[1] ? "ours" : "edited";
}

/** The file is of another note (an id used again after a restore) or holds a newer version than the database: it may be the only copy. */
function holdsMore(raw: string, n: NoteRecord): boolean {
  const { created_at, updated_at, rev } = parseNoteFile(raw).fm;
  return created_at !== n.created_at || Number(rev) > n.rev || String(updated_at) > n.updated_at;
}

/** Move a file out of the way (never overwritten, never deleted). */
function keepAside(root: string, p: string, now: Date): void {
  const to = join(root, KEPT, `${basename(p, ".md").slice(0, 100)}.${now.toISOString().slice(0, 10)}-${randomBytes(4).toString("hex")}.md`);
  refuseSymlinks(root, p);
  refuseSymlinks(root, to);
  mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
  assertInsideRoot(root, p);
  assertInsideRoot(root, to);
  renameSync(p, to);
}

function removeFile(root: string, p: string): void {
  refuseSymlinks(root, p);
  assertInsideRoot(root, p);
  rmSync(p);
  try {
    if (dirname(p) !== root) rmdirSync(dirname(p)); // only when that emptied the folder
  } catch {
    /* not empty */
  }
}

const nameEnding = (i: { origin: string; id: number }): string => noteFileName("", i.origin, i.id).replace(/^note/, "");

const README = [
  "Your Monomem notes as plain text, one file per note. Any text editor opens them.",
  "",
  "Monomem refreshes this folder once a day while it runs. It is a copy, one way:",
  "  - changing a file here does not change the note. A file you changed is moved to .kept at the next refresh.",
  "  - a note you forget or delete leaves this folder at the next refresh.",
  "  - .kept also gets files of notes this database does not know (after a reset or a restore). Monomem never empties it.",
  "  - these files are NOT encrypted. Anyone who can open this folder can read them.",
  "  - unconfirmed: true  at the top of a file means the note came from outside content and nobody has checked it.",
  "",
  "Refresh now:  monomem backup --plain now       Turn it off:  monomem backup --plain off   (add --delete to remove the files)",
  "To edit notes as files, use  monomem export --format md --dir <folder>  and  monomem import --dir <folder>  instead.",
  "",
].join("\n");

export interface PlainCopyResult extends PlainCopyStatus {
  /** False when nothing was done: see `reason`. */
  made: boolean;
  reason?: "off" | "not due" | "busy" | "closed";
  dir: string;
  written?: number;
  removed?: number;
}

/**
 * Once a UTC day; a run that failed or left notes behind is tried again after most of an hour (by one process, not by every app).
 * Also when the label limit became stricter since: only stricter, or two apps with different settings would take turns all day.
 */
function due(last: PlainCopyStatus, now: Date, root: string, ceiling: Sensitivity): boolean {
  if (last.max && sensitivityRank(ceiling) < sensitivityRank(last.max)) return true;
  if (!last.ok) return Math.abs(now.getTime() - Date.parse(last.at)) > 50 * 60_000;
  return last.at.slice(0, 10) !== now.toISOString().slice(0, 10) || !existsSync(root);
}

/**
 * Bring the plain copy up to date. Never throws: a failure is recorded (plain-copy-status.json) and returned. Without
 * `force` it runs only when due.
 */
export async function runPlainCopy(store: Store, dbPath: string, o: { dataDir: string; env?: NodeJS.ProcessEnv; now?: Date; force?: boolean; by?: string }): Promise<PlainCopyResult> {
  const env = o.env ?? process.env;
  const now = o.now ?? new Date();
  const root = plainCopyDir(dbPath);
  const data = dirname(dbPath);
  if (!plainCopyOn(env, o.dataDir)) return { made: false, reason: "off", ok: true, at: now.toISOString(), dir: root };
  const at = now.toISOString();
  const nothing = (reason: PlainCopyResult["reason"]): PlainCopyResult => ({ made: false, reason, ok: true, at, dir: root });
  if (!store.db.isOpen) return nothing("closed");
  const last = readPlainCopyStatus(data);
  const lastOk = last?.ok ? last.at : last?.last_ok;
  const record = (st: PlainCopyStatus): PlainCopyStatus => {
    const full = { ...st, ...(!st.ok && lastOk ? { last_ok: lastOk } : {}) };
    try {
      writePlainCopyStatus(full, data);
    } catch {
      /* the data folder is not writable: monomem check reports that on its own */
    }
    return full;
  };
  const refused = (): boolean => encryptionEnabled(data) && !readUiSettings(o.dataDir).plain_copy_encrypted;
  let lock: Lock | null = null;
  let max: Sensitivity;
  try {
    max = plainCopyCeiling(env, o.dataDir);
  } catch (e) {
    return { ok: false, at, error: (e as Error).message, made: false, dir: root }; // this process's setting is wrong: not recorded, or it would hold back the others
  }
  try {
    if (!o.force && last && !due(last, now, root, max)) return { ...last, made: false, reason: "not due", dir: root };
    if (refused() || (notesSealed(store, dbPath) && !readUiSettings(o.dataDir).plain_copy_encrypted)) throw new Error(ENCRYPTED_REFUSAL);
    lock = acquireLock(dbPath);
    if (!lock) return nothing("busy"); // the server or another app is at it
    const held = lock;
    // Looked at again all through the copy: a key made or the switch turned off in the middle stops it there.
    const goOn = (): void => {
      held.beat();
      if (refused()) throw new Error(ENCRYPTED_REFUSAL);
      if (!plainCopyOn(env, o.dataDir)) throw new SwitchedOff();
    };
    const { written, removed, ...r } = await copyNotes(store, root, max, now, goOn);
    audit({ op: "export", label: o.by ?? "server", kind: "export", detail: `plain-copy notes=${r.notes}` });
    const error = r.problems ? `${r.problems} note(s) or file(s) could not be copied (a note that cannot be read, a full disk, or a file another program holds); earlier copies of them were kept` : undefined;
    return { ...record({ ok: !error, at, max, ...r, ...(error ? { error } : {}) }), made: true, dir: root, written, removed };
  } catch (e) {
    if (e instanceof SwitchedOff) return nothing("off");
    // The app closed its store in the middle: not a failure, the next process carries on.
    if (!store.db.isOpen) return nothing("closed");
    return { ...record({ ok: false, at, error: (e as Error).message }), made: false, dir: root };
  } finally {
    lock?.release();
  }
}
class SwitchedOff extends Error {}

/** Temp files of a killed copy hold note text and nothing else looks at dot-files: removed at the start of a copy and by --delete. */
function sweepTemp(root: string): void {
  for (const d of [root, ...readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => join(root, e.name))]) {
    try {
      for (const f of readdirSync(d)) if (SAFE_WRITE_TEMP.test(f)) rmSync(join(d, f), { force: true });
    } catch {
      /* a folder of yours Monomem cannot read */
    }
  }
}

async function copyNotes(store: Store, root: string, ceiling: Sensitivity, now: Date, goOn: () => void): Promise<{ notes: number; written: number; removed: number; left_out: Record<string, number>; moved: number; problems: number }> {
  const self = store.storeId();
  const origins = store.syncOrigins();
  privateDir(root);
  sweepTemp(root);
  const keep = new Set<string>();
  /** Name endings (`--<origin>-<id>.md`) of notes that could not be copied now: their older file stays, whatever its title was. */
  const unread = new Set<string>();
  /** Every note of this database: when it was made. After a restore new notes get the ids of lost ones; this tells them apart. */
  const born = new Map<number, string>();
  const out: Record<string, number> = {};
  let notes = 0;
  let written = 0;
  let removed = 0;
  let moved = 0;
  let problems = 0;
  let since = performance.now();
  const breathe = async (): Promise<void> => {
    if (performance.now() - since < YIELD_MS) return;
    await new Promise<void>((r) => setImmediate(r));
    since = performance.now();
    goOn();
  };

  for (let after = 0; ; ) {
    const page = store.exportBatch(after, PAGE, { skipUnreadable: true }); // gate-ok: the owner's own copy; labels, trust and kind are applied below
    if (!page.length) break;
    after = page[page.length - 1].id;
    const visible = new Set(store.filterVisible(page).map((n) => n.id));
    for (const n of page) {
      await breathe();
      born.set(n.id, n.created_at);
      const why = leftOut(n, ceiling) ?? (visible.has(n.id) ? null : "hidden_writer");
      if (why) {
        out[why] = (out[why] ?? 0) + 1;
        continue;
      }
      const o = origins.get(n.id);
      const identity = o ? { origin: o.origin, id: o.originId } : { origin: self, id: n.id };
      // Sealed with a key that is gone, or changed outside Monomem (a placeholder instead of the text): the older file is better than none.
      if (n.unreadable || n.title === WITHHELD_TITLE) {
        unread.add(nameEnding(identity));
        problems++;
        continue;
      }
      const path = notePath(root, n.namespace, n.title, identity.origin, identity.id);
      keep.add(path); // also when this file cannot be written below
      try {
        const text = sealFile(renderNoteFile(n, identity, { foreign: identity.origin !== self, unconfirmed: n.unconfirmed === true }));
        const current = safeRead(root, path);
        if (current === text) {
          notes++;
          continue;
        }
        if (current !== null && (fileState(current) !== "ours" || holdsMore(current, n))) {
          keepAside(root, path, now);
          moved++;
        }
        safeWrite(root, path, text);
        notes++;
        written++;
      } catch {
        unread.add(nameEnding(identity)); // after a rename the older file has another name: keep that one too
        problems++; // counted, not named: a file name holds words of the title
      }
    }
  }

  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return p;
    }
  };
  // Did this database ever hold that note? Its own ids up to the highest one handed out, or a note it imported (deleted since or not).
  const highest = Number((store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'notes'").get() as { seq: number } | undefined)?.seq ?? 0);
  const knew = (origin: unknown, id: unknown, created: unknown): boolean =>
    typeof origin === "string" && typeof id === "number" && (origin === self ? id <= highest && (born.get(id) ?? created) === created : store.syncLookup(origin, id) !== null || store.syncDeleted(origin, id) !== undefined);
  const kept = new Map([...keep].map((p) => [p.toLowerCase(), p]));
  for (const p of listNoteFiles(root)) {
    await breathe();
    if (keep.has(p) || [...unread].some((end) => p.endsWith(end))) continue;
    // Windows and macOS: namespaces "Work" and "work" share one folder, so the name on disk can differ in case only.
    const twin = kept.get(p.toLowerCase());
    if (twin && real(twin) === real(p)) continue;
    try {
      const raw = readFileSync(p, "utf8");
      const state = fileState(raw);
      if (state === "foreign") continue; // your own file
      const { origin, id, created_at } = parseNoteFile(raw).fm;
      if (state === "ours" && knew(origin, id, created_at)) {
        removeFile(root, p);
        removed++;
      } else {
        keepAside(root, p, now);
        moved++;
      }
    } catch {
      problems++;
    }
  }
  const readme = join(root, "README.txt");
  if (safeRead(root, readme) === null) safeWrite(root, readme, README); // never over a README.txt of yours
  return { notes, written, removed, left_out: out, moved, problems };
}

/** Remove the files Monomem wrote. What it did not write, and files changed by hand, stay: `left` is how many. Null while a copy is being made. */
export function deletePlainCopy(dbPath: string): { removed: number; left: number } | null {
  if (!isFolder(plainCopyDir(dbPath))) return { removed: 0, left: 0 };
  const lock = acquireLock(dbPath);
  if (!lock) return null;
  try {
    return deleteFiles(dbPath);
  } finally {
    lock.release();
  }
}

function deleteFiles(dbPath: string): { removed: number; left: number } {
  const root = plainCopyDir(dbPath);
  let removed = 0;
  sweepTemp(root);
  for (const p of listNoteFiles(root)) {
    try {
      if (fileState(readFileSync(p, "utf8")) !== "ours") continue;
      removeFile(root, p);
      removed++;
    } catch {
      /* counted in `left` below */
    }
  }
  try {
    if (safeRead(root, join(root, "README.txt")) === README) rmSync(join(root, "README.txt"), { force: true });
  } catch {
    /* counted in `left` */
  }
  rmSync(join(dirname(dbPath), "plain-copy-status.json"), { force: true });
  const left = readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !relative(root, join(e.parentPath, e.name)).startsWith(`.git${sep}`)).length;
  try {
    if (!readdirSync(root).length) rmdirSync(root);
  } catch {
    /* a link to another folder: the link stays */
  }
  return { removed, left };
}

const isFolder = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** Readable note files on the disk, by name (`check` and `encrypt enable` ask): Monomem's own, and those moved to .kept/. */
export function plainFileCount(dbPath: string): { copies: number; kept: number } {
  const root = plainCopyDir(dbPath);
  const kept = join(root, KEPT);
  return { copies: listNoteFiles(root).filter((f) => /--[0-9a-f]{8}-\d+\.md$/.test(f)).length, kept: isFolder(kept) ? readdirSync(kept).length : 0 };
}
/** "3 readable files in <dir>" and how to remove them, or "" when there are none. Nothing here deletes .kept/: a person looks first. */
export function plainFilesLeft(dbPath: string): string {
  const { copies, kept } = plainFileCount(dbPath);
  const root = plainCopyDir(dbPath);
  return [
    ...(copies ? [`${copies} readable note file(s) are in ${root}; remove them: monomem backup --plain off --delete`] : []),
    ...(kept ? [`${kept} file(s) set aside are in ${join(root, KEPT)}; Monomem never deletes those: look at them and delete that folder yourself`] : []),
  ].join(". ");
}

const LEFT_OUT_WORDS: Record<string, string> = {
  above_label: "labelled above the limit",
  hidden_writer: "from a distrusted writer",
  replaced: "replaced by a newer note",
  captured: "captured session records",
};
/** "2 labelled above the limit, 1 replaced by a newer note"; forgotten notes are not worth a mention. */
export function leftOutText(left: Record<string, number> | undefined): string {
  return Object.entries(left ?? {})
    .filter(([k, n]) => n > 0 && LEFT_OUT_WORDS[k])
    .map(([k, n]) => `${n} ${LEFT_OUT_WORDS[k]}`)
    .join(", ");
}
