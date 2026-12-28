// Plain-file sync: export the store as one Markdown file per note, and merge
// a directory of such files back in. Built for git / Syncthing / Dropbox:
//
//   <dir>/<namespace>/<slug>--<origin8>-<id>.md
//
//   ---
//   id: 12
//   origin: "5f0c...-uuid"          # store that first wrote the note
//   namespace: "work"
//   title: "Release cadence"
//   tags: ["decision"]
//   source: "claude-code"
//   created_at: "2026-10-14T09:00:00.000Z"
//   updated_at: "2026-10-15T10:30:00.000Z"
//   rev: 3
//   hash: "9b1f0c2a7d3e4f51"         # content hash at export = the merge base
//   ---
//   Ship weekly on Thursdays.
//
// Export is deterministic: fixed key order, JSON-encoded scalars (valid
// YAML), LF endings, one trailing newline, files written only when their
// bytes change, notes in id order. Filenames do not depend on which machine
// exported, so two machines exporting into one git repo converge.
//
// Identity across machines: every store has a uuid (_meta store_uuid). A
// note's identity is (origin, id) where origin is the store that first
// wrote it. Importing another store's file creates a local note and records
// the mapping (sync_map), so the next import updates that note instead of
// duplicating it, and this store's own export keeps the original identity.
//
// Merge (import) is three-way. The base is the content hash this store last
// exported or merged for the note (sync_base), falling back to the `hash`
// in the file's front-matter for a note this store has never synced:
//   file unchanged since export, store unchanged -> nothing to do
//   file edited, store unchanged                 -> file wins (update)
//   file unchanged, store edited                 -> store wins (skip)
//   both edited, same content                    -> nothing to do
//   both edited, different content (conflict)    -> the newer side wins
//     (front-matter updated_at vs store updated_at; file mtime is ignored --
//     sync tools rewrite it) and the losing version is written to
//     <dir>/.conflicts/ -- never lost.
// Every import write goes through the store's write path, so the memory
// linter runs on it (blocked / quarantined files are reported; content
// already pending in quarantine is not queued twice). Import never deletes
// notes; a file for a note deleted in this store is skipped unless it was
// edited, in which case the note is restored and the file rewritten with
// the restored note's identity. A file may only claim a note of THIS store
// that this store exported or merged (sync_base), and may not move a note
// to another namespace unless `allowMove` is set.
//
// Export never overwrites a file edited since the last sync (it is skipped
// and reported: import first) unless `force`, which first copies the file to
// .conflicts/. Prune removes only stale copies this store can account for
// (a renamed note's old file, or a deleted own note's unedited file), never
// another machine's unimported file. Every write refuses symlinked path
// segments under the sync dir and goes through temp file + rename.

import {
  closeSync,
  constants as fsc,
  existsSync,
  lstatSync,
  openSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  Store,
  ValidationError,
  QuarantinedError,
  captureFieldsOf,
  needsHumanConfirm,
  type NoteRecord,
} from "./store.js";
import { HEADER_LINE, claimNames, fieldKey, headerClaim, headerDate, otherHeaderLines, touchedBy, touchedNames } from "./sync/writers.js";
import { FILE_REF_KEYS, fileRefsFrom, keepFileRefs, leftOutOf, type FileRefKey, type RefLeftOut } from "./store/file-refs.js";
import { folderMapKey, readFolderMap } from "./sync/folder-map.js";
import { printable } from "./security.js";
import { addWriterClaims } from "./store/writer-claims.js";
import { maybeEmbed } from "./search-service.js";
import { quarantineWrite } from "./store/quarantine.js";
import type { LintFinding } from "./lint.js";
import { contentHash, lf, normTags, type NoteContent } from "./sync-hash.js";
import { addMarker, applyMarker, machineLabel, markerLines, markerOf, MACHINES_DIR, readHandled, rememberMachine, STORE_ID, writeHandled, type Marker } from "./sync/marks.js";
import { type Sensitivity, DEFAULT_SENSITIVITY, parseSensitivity, sensitivityVisible, SENSITIVITY_HELP } from "./sensitivity.js";


/** The approval tag family is store-keyed: a file can neither carry nor mint one. */
const APPROVAL_TAG_PREFIX = "task.approval:";

/** Tags to store for an imported file: everything except approvals (which stay as the store has them). */
function importTags(fileTags: readonly string[], localTags: readonly string[] = []): string[] {
  const keepLocal = localTags.filter((t) => t.startsWith(APPROVAL_TAG_PREFIX));
  return [...fileTags.filter((t) => !t.startsWith(APPROVAL_TAG_PREFIX)), ...keepLocal];
}

/** What a sync dispute is held with (shown in `monomem review` / quarantine list). */
const DISPUTE: LintFinding = { category: "approval", label: "edited on two computers: this is the other version (approve to use it)", field: "body" };

/**
 * Both computers edited a note: the newer text is live, and the other one waits as a held edit of the note (pinned to its
 * current version), so a person picks; nothing is overwritten unseen. Returns 1 when a held edit was added.
 */
function holdOtherVersion(store: Store, live: NoteRecord, other: { namespace: string; title: string; body: string; tags: string[] }, fromFile: boolean, names?: string[]): number {
  if (store.pendingQuarantineId(other.namespace, other.title, other.body, other.tags) !== null) return 0;
  quarantineWrite(store, { op: "update", targetId: live.id, ifRev: live.rev, namespace: live.namespace, title: other.title, body: other.body, tags: other.tags, sensitivity: live.sensitivity, findings: [DISPUTE], importedUnverified: fromFile, claims: { names } });
  return 1;
}

/** Front-matter keys, in the order export writes them. */
const KEYS = [
  "id",
  "origin",
  "namespace",
  "title",
  "tags",
  "source",
  "created_at",
  "updated_at",
  "rev",
  // Who wrote the note on the machine that exported it (`<server_id>/<label>`).
  // An UNVERIFIED claim: a file can say anything. The importing store keeps it
  // only as `imported_written_by` and never lets it count as a writer (see docs/trust.md).
  "origin_writer",
  "hash",
] as const;

export { contentHash, type NoteContent };

/** Most bytes of a slug: a file name is at most 255 bytes, and 60 letters of four bytes each would pass it with the id behind them. */
const SLUG_BYTES = 216;

/** Readable slug: keeps Unicode letters/digits (Greek, CJK), drops accents. */
function slugify(title: string, max = 60): string {
  let bytes = 0;
  const s = Array.from(
    title
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+/, "")
  )
    .slice(0, Math.max(1, max))
    .filter((c) => (bytes += Buffer.byteLength(c)) <= SLUG_BYTES)
    .join("")
    .replace(/-+$/g, "");
  return s || "note";
}

const WIN_RESERVED = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;
const FOLDER_MAX = 64;

/** A filesystem-safe folder for a namespace (cosmetic: front-matter wins). */
export function namespaceFolder(ns: string): string {
  let f = ns
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .slice(0, FOLDER_MAX)
    .replace(/[. ]+$/, "") // Windows strips trailing dots / spaces
    .replace(/^\./, "_"); // dot-folders are skipped on import
  if (WIN_RESERVED.test(f)) f = `_${f}`;
  return f || "_";
}

/** Keep <dir>/<folder>/<file> under Windows' 260-char MAX_PATH. */
const PATH_BUDGET = 250;

export function noteFileName(title: string, origin: string, id: number, maxSlug = 60): string {
  return `${slugify(title, maxSlug)}--${origin.replace(/-/g, "").slice(0, 8)}-${id}.md`;
}

/** Note file path under `dir`, shortening the slug to fit PATH_BUDGET. */
export function notePath(dir: string, namespace: string, title: string, origin: string, id: number): string {
  const folder = namespaceFolder(namespace);
  const fixed = join(dir, folder, `--${origin.replace(/-/g, "").slice(0, 8)}-${id}.md`).length;
  return join(dir, folder, noteFileName(title, origin, id, Math.min(60, Math.max(1, PATH_BUDGET - fixed))));
}

// ---- Symlink-safe file IO under the sync dir --------------------------------
// The sync dir is shared with other machines and tools; a planted symlink
// (dir/work -> ~/.ssh) must never redirect a write or delete outside it.

/** Throw if any existing segment of `p` below `root` is a symlink. */
export function refuseSymlinks(root: string, p: string): void {
  let cur = root;
  for (const seg of relative(root, p).split(sep).filter(Boolean)) {
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return; // missing: nothing below it exists either
    }
    if (st.isSymbolicLink()) throw new ValidationError(`refusing to follow symlink: ${relative(root, cur)}`);
  }
}

/**
 * Re-check, right before touching `p`, that its real parent directory is
 * inside the real sync root (closes the gap between refuseSymlinks and the
 * write/rename/rm: a directory swapped for a symlink in between).
 */
export function assertInsideRoot(root: string, p: string): void {
  const r = realpathSync(root);
  const d = realpathSync(dirname(p));
  if (d !== r && !d.startsWith(r.endsWith(sep) ? r : r + sep)) {
    throw new ValidationError(`refusing to write outside the sync dir: ${relative(root, p)}`);
  }
}

/** Write `text` to `p` (under `root`) via temp file + rename, no symlinks. */
export function safeWrite(root: string, p: string, text: string): void {
  refuseSymlinks(root, p);
  mkdirSync(dirname(p), { recursive: true });
  refuseSymlinks(root, p);
  assertInsideRoot(root, p);
  // Its own short name: the note's name plus a suffix could pass the 255-byte limit of a file name.
  const tmp = join(dirname(p), `.mm-${process.pid}-${Date.now()}-${randomBytes(3).toString("hex")}.tmp`);
  try {
    // O_EXCL (+ O_NOFOLLOW where the platform has it): never follow or reuse
    // an existing path; owner-only like the rest of the data.
    const fd = openSync(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), 0o600);
    try {
      writeFileSync(fd, text); // writes everything or throws (writeSync can stop short on a full disk)
    } finally {
      closeSync(fd);
    }
    assertInsideRoot(root, p);
    renameRetry(tmp, p);
  } catch (e) {
    rmSync(tmp, { force: true }); // a full disk or a refused rename never leaves half a file or note text behind
    throw e;
  }
}

/** A temp file safeWrite left behind when its process was killed. */
export const SAFE_WRITE_TEMP = /^\.mm-\d+-\d+-[0-9a-f]{6}\.tmp$/;

/** Windows refuses a rename for a moment while antivirus, OneDrive or an editor has the file open: three short tries. */
function renameRetry(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try {
      return renameSync(from, to);
    } catch (e) {
      if (process.platform !== "win32" || i >= 3 || !/^(?:EPERM|EBUSY|EACCES)$/.test((e as NodeJS.ErrnoException).code ?? "")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40 * (i + 1));
    }
  }
}

/** Read an existing file under `root` (null if missing), refusing symlinks. */
export function safeRead(root: string, p: string): string | null {
  refuseSymlinks(root, p);
  try {
    return readFileSync(p, "utf8");
  } catch (e) {
    // Only "not there" is null. A file that exists but cannot be read (permissions, open elsewhere) must not look missing: the caller would write over it.
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Render one note as Markdown with YAML front-matter. */
export function renderNoteFile(
  note: NoteRecord,
  identity: { origin: string; id: number },
  extra: { distrusted?: boolean; unconfirmed?: boolean; foreign?: boolean; files?: Array<{ path: string; action: string }>; marker?: Marker | null; onDisk?: Record<string, unknown> } = {}
): string {
  const fm: Record<(typeof KEYS)[number], unknown> = {
    id: identity.id,
    origin: identity.origin,
    namespace: note.namespace,
    title: note.title,
    tags: note.tags,
    source: note.source,
    created_at: note.created_at,
    updated_at: note.updated_at,
    rev: note.rev,
    // A note that came from another computer keeps the writer its file came with. Writing this computer's importer
    // name instead made every computer rewrite every file on every sync (endless commits).
    origin_writer: extra.foreign ? note.imported_written_by || "" : note.writer_id || note.written_by || "",
    hash: contentHash(note),
  };
  // The file already holds this very text (`onDisk`: its header), saved at the same time or later: how it describes the edit stays.
  // After an edit on another computer (or an approval, or a clock that is behind) each store has its own time, rev and stamp for
  // it, and both used to rewrite the file at every sync, for ever. The later description wins on both; a made-up time in the future does not.
  const d = extra.onDisk;
  const at = d && typeof d.updated_at === "string" ? Date.parse(d.updated_at) : NaN;
  const mine = Date.parse(note.updated_at);
  if (d && (at === mine || (at > mine && at < Date.now() + 86_400_000)) && d.hash === fm.hash && typeof d.origin_writer === "string" && (d.origin_writer || !fm.origin_writer) && typeof d.rev === "number") {
    fm.updated_at = d.updated_at;
    fm.origin_writer = d.origin_writer;
    fm.rev = d.rev;
    if (typeof d.source === "string") fm.source = d.source;
  }
  const lines = KEYS.map((k) => `${k}: ${JSON.stringify(fm[k])}`);
  // Everyone else in the note's writer set, so a distrusted writer's text is still known as theirs on the next computer. Only a
  // note with such a name has the line, so other files are byte-identical to before.
  const touched = touchedNames(note, String(fm.origin_writer), extra.foreign === true, d ? touchedBy(d) : []);
  if (touched.length) lines.push(`touched_by: ${JSON.stringify(touched)}`);
  // The ids an import file named (store/file-refs.ts), so they come back with the file. Only a note with them has the lines.
  for (const k of FILE_REF_KEYS) if (note.file_refs?.[k] !== undefined) lines.push(`${k}: ${JSON.stringify(note.file_refs[k])}`);
  // Written only for a note the trust policy hides from agents (export --include-distrusted).
  if (extra.distrusted) lines.push("distrusted: true");
  // Written only by the daily plain copy (plain-copy.ts): a note from outside content that no person confirmed.
  if (extra.unconfirmed) lines.push("unconfirmed: true");
  // v17: only a labelled note (anything but the default "internal") carries a label, so other files are byte-identical to before.
  if (note.sensitivity) lines.push(`sensitivity: ${JSON.stringify(note.sensitivity)}`);
  // 1.5.0 (U-11): an operator pin travels, so the other machine's agents cannot edit the note either. Only a pinned note's file has it.
  if (note.pinned) lines.push("pinned: true");
  // v16: only a captured row carries these, so an ordinary note's file is byte-identical to before.
  if (note.kind && note.kind !== "note") {
    lines.push(`kind: ${JSON.stringify(note.kind)}`, `session_id: ${JSON.stringify(note.session_id ?? "")}`);
    if (note.obs_type) lines.push(`obs_type: ${JSON.stringify(note.obs_type)}`);
    if (extra.files?.length) lines.push(`files: ${JSON.stringify(extra.files)}`);
  }
  // A8: the archive marker (tombstone) goes last, so a 1.5 peer's file and ours differ only by these lines.
  if (extra.marker) lines.push(...markerLines(extra.marker));
  return `---\n${lines.join("\n")}\n---\n${lf(note.body)}\n`;
}

/** Where a comment starts after a value (` # ...`), outside quotes; -1: there is none. */
function commentAt(v: string): number {
  const quote = v[0] === '"' || v[0] === "'" ? v[0] : "";
  let i = 1;
  if (quote) {
    while (i < v.length && v[i] !== quote) i += quote === '"' && v[i] === "\\" ? 2 : 1;
    if (i >= v.length) return -1;
  }
  for (i = v.indexOf("#", i); i > 0; i = v.indexOf("#", i + 1)) if (/\s/.test(v[i - 1]) && (i + 1 === v.length || /\s/.test(v[i + 1]))) return i;
  return -1;
}

/** Parse one YAML-ish scalar / flow sequence written by us or by a human. */
function parseValue(raw: string): unknown {
  const v = raw.trim();
  if (v === "") return "";
  if (/^["[{]|^-?\d|^(true|false|null)$/.test(v)) {
    try {
      return JSON.parse(v);
    } catch {
      /* hand-written YAML: fall through */
    }
  }
  if (v.startsWith("[") && v.endsWith("]")) {
    return v
      .slice(1, -1)
      .split(",")
      .map((x) => x.trim().replace(/^['"]|['"]$/g, ""))
      .filter(Boolean);
  }
  // `codex # the builder`: a comment after a value. "Issue #12" is not one, although strict YAML would cut it there.
  const cut = commentAt(v);
  if (cut > 0) return parseValue(v.slice(0, cut));
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
  return v;
}

export interface ParsedFile {
  fm: Record<string, unknown>;
  body: string;
  hasFrontMatter: boolean;
  /** The header as written, between its two `---` lines. */
  header?: string;
}

/** Parse a note file: front-matter (if any) + body. CRLF is normalized. */
export function parseNoteFile(text: string): ParsedFile {
  const t = lf(text).replace(/^\uFEFF/, ""); // Windows tools may start a file with a byte-order mark; the header follows it
  const stripOne = (b: string): string => (b.endsWith("\n") ? b.slice(0, -1) : b);
  if (!t.startsWith("---\n")) return { fm: {}, body: stripOne(t), hasFrontMatter: false };
  const end = t.indexOf("\n---\n", 3);
  const endAtEof = end < 0 && t.endsWith("\n---") ? t.length - 4 : -1;
  const close = end >= 0 ? end : endAtEof;
  if (close < 0) return { fm: {}, body: stripOne(t), hasFrontMatter: false };
  const fm: Record<string, unknown> = {};
  let listKey: string | null = null;
  let block: { key: string; join: string } | null = null; // `title: >-`: the indented lines below are its value
  for (const line of t.slice(4, close).split("\n")) {
    if (block && (/^\s/.test(line) || !line)) {
      fm[block.key] = `${String(fm[block.key])}${fm[block.key] && line.trim() ? block.join : ""}${line.trim()}`;
      continue;
    }
    block = null;
    // An item of a list, or the `name:` below `author:`.
    const item = /^\s*-\s+(.*)$/.exec(line) ?? /^\s+(name\s*:.*)$/i.exec(line);
    if (item && listKey) {
      (fm[listKey] as unknown[]).push(parseValue(item[1]));
      continue;
    }
    const m = HEADER_LINE.exec(line);
    if (!m) continue;
    const key = fieldKey(m[1]); // `Title:` and `title:` are one field; the first one counts
    const sign = /^([|>])[+-]?\d*$/.exec(m[2].trim());
    listKey = null;
    if (Object.hasOwn(fm, key)) continue;
    if (sign) {
      fm[key] = "";
      block = { key, join: sign[1] === "|" && key !== "title" ? "\n" : " " };
    } else if (m[2].trim() === "") {
      fm[key] = [];
      listKey = key;
    } else fm[key] = parseValue(m[2]);
  }
  const body = end >= 0 ? t.slice(end + 5) : "";
  return { fm, body: stripOne(body), hasFrontMatter: true, header: t.slice(4, close) };
}

/** All .md files one or two levels deep, skipping dot-directories. */
export function listNoteFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory() && depth < 2) walk(p, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) out.push(p);
    }
  };
  walk(dir, 1);
  return out.sort();
}

/** How many .md files lie below the one folder level listNoteFiles reads, so that leaving them out is said. */
export function countDeeper(dir: string): number {
  let n = 0;
  const walk = (d: string, depth: number): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (e.isDirectory()) walk(join(d, e.name), depth + 1);
      else if (depth > 1 && e.isFile() && e.name.toLowerCase().endsWith(".md")) n++;
    }
  };
  walk(dir, 0);
  return n;
}

/** A sync tool's conflict copy of a note file: merged by a person, never read. */
export const CONFLICT_COPY = /\.sync-conflict-|\(conflicted copy/i;

export function isOurFile(p: ParsedFile): boolean {
  return p.hasFrontMatter && typeof p.fm.origin === "string" && STORE_ID.test(p.fm.origin) && typeof p.fm.id === "number";
}

/**
 * A file of the daily readable copy (plain-copy.ts writes a `copy_hash` line into each). For the store that wrote it the
 * copy goes one way, out: both imports leave such a file alone and say so, where "this store never exported it" and
 * "plain import reads it" each pointed at the other. Another store, or this one after it lost the note, still takes the
 * file in: that is the way back without the database.
 */
export function isPlainCopyFile(p: ParsedFile): boolean {
  return isOurFile(p) && typeof p.fm.copy_hash === "string";
}
export const PLAIN_COPY_FILE = "a file of the daily readable copy (monomem backup --plain); that copy is one way, so nothing in it is brought in. To edit notes as files: monomem export --format md --dir <folder>";

/**
 * The note content a file stands for. Title: front-matter, else a leading
 * "# Heading", else the filename. Namespace: front-matter, else the folder.
 */
export function fileContent(parsed: ParsedFile, file: string, dir: string): NoteContent {
  const { fm } = parsed;
  let body = parsed.body;
  let title = typeof fm.title === "string" ? fm.title : typeof fm.title === "number" ? String(fm.title) : "";
  if (!title.trim()) {
    const h = /^#[ \t]+(.+)\n?/.exec(body);
    if (h) {
      title = h[1].trim();
      body = body.slice(h[0].length).replace(/^\n/, "");
    } else {
      title = basename(file, ".md");
    }
  }
  const namespace =
    typeof fm.namespace === "string" && fm.namespace.trim()
      ? fm.namespace.trim()
      : dirname(file) !== dir
        ? basename(dirname(file))
        : "default";
  if (isOurFile(parsed)) return { namespace, title, body, tags: normTags(fm.tags) };
  // Someone else's file: header lines a note has no field for (`auditor: claude`, `reason: no tests`) go under the text, not away.
  const more = otherHeaderLines(parsed.header ?? "", fm);
  if (more) body = [body.trimEnd(), `From the file's header:\n${more}`].filter(Boolean).join("\n\n");
  return { namespace, title, body, tags: normTags(typeof fm.tags === "string" ? fm.tags.split(",") : fm.tags) };
}

export interface ExportResult {
  dir: string;
  notes: number;
  written: number;
  unchanged: number;
  removed: number;
  /** Files left alone (edited since the last sync, unsafe path, IO error). */
  skipped: Array<{ file: string; detail: string }>;
}

/**
 * Write one Markdown file per note under `dir`. A file edited since the last
 * sync is skipped (import it first) unless `force`, which saves it to
 * .conflicts/ before overwriting. With `prune` (default) the stale file of a
 * renamed note, or the unedited file of a note this store deleted, is
 * removed; other files are never touched.
 */
export function exportMarkdown(
  store: Store,
  dir: string,
  opts: { namespace?: string; prune?: boolean; force?: boolean; includeDistrusted?: boolean; maxSensitivity?: Sensitivity } = {}
): ExportResult {
  const self = store.storeId();
  // A vault is a plain folder (often a git repo or a synced drive) that nothing in Monomem guards. A ceiling here keeps the
  // labelled notes out of it: the option, else MONOMEM_EXPORT_MAX_SENSITIVITY. A value that is not a label stops the export
  // (fail closed) instead of exporting everything.
  const envCeiling = (process.env.MONOMEM_EXPORT_MAX_SENSITIVITY ?? "").trim();
  const ceiling: Sensitivity | undefined = opts.maxSensitivity ?? (envCeiling ? (parseSensitivity(envCeiling) ?? undefined) : undefined);
  if (opts.maxSensitivity === undefined && envCeiling && !ceiling) {
    throw new Error(`MONOMEM_EXPORT_MAX_SENSITIVITY must be ${SENSITIVITY_HELP} (got ${JSON.stringify(envCeiling)}); nothing was exported`);
  }
  const origins = store.syncOrigins();
  mkdirSync(dir, { recursive: true });
  const everything = store.exportAll().filter((n) => !opts.namespace || n.namespace === opts.namespace); // gate-ok: the vault export skips hidden notes itself (hiddenIds) unless --include-distrusted
  // A vault is a folder other tools and agents read, outside every read gate: notes touched by a
  // distrusted writer are left out (and their earlier, unedited files pruned) unless asked for,
  // and then each such file is marked `distrusted: true`.
  // A8: an archived (forgotten) note that was synced before keeps its file, with an archive marker and the same body, so the
  // forget reaches the other computers and nobody writes the file back (pruning it made an endless remove / re-add loop).
  // One that was never synced stays out of the folder.
  const trustVisible = opts.includeDistrusted ? everything : store.filterVisible(everything);
  const shown = ceiling ? trustVisible.filter((n) => sensitivityVisible(n.sensitivity ?? DEFAULT_SENSITIVITY, ceiling)) : trustVisible;
  const notes = shown.filter((n) => !n.archived_at || store.syncBase(n.id) !== null);
  // A Set of the visible ids: `notes.includes(n)` per note made this quadratic in the number of hidden notes.
  const visibleIds = new Set<number>(notes.map((n) => n.id));
  // (A note above the export ceiling is hidden the same way: it is not written, and an earlier unedited file of it is pruned.)
  const hiddenIds = new Set<number>(everything.filter((n) => !visibleIds.has(n.id)).map((n) => n.id));
  const marked = new Set<number>(opts.includeDistrusted ? store.markDistrusted(everything).filter((n) => n.distrusted).map((n) => n.id) : []);
  const keep = new Set<string>();
  /** local id -> [merge base before this export, current content hash] */
  const exported = new Map<number, [string | null, string]>();
  const skipped: ExportResult["skipped"] = [];
  let written = 0;
  let unchanged = 0;
  const files = store.noteFiles(notes.filter((n) => n.kind && n.kind !== "note").map((n) => n.id));
  for (const note of notes) {
    const o = origins.get(note.id);
    const identity = o ? { origin: o.origin, id: o.originId } : { origin: self, id: note.id };
    const path = notePath(dir, note.namespace, note.title, identity.origin, identity.id);
    const rel = relative(dir, path);
    if (path.length > PATH_BUDGET) {
      skipped.push({ file: rel, detail: `path is ${path.length} characters (limit ${PATH_BUDGET}); use a sync folder closer to the drive root` });
      continue;
    }
    keep.add(path);
    const hash = contentHash(note);
    const base = store.syncBase(note.id);
    exported.set(note.id, [base, hash]);
    try {
      const current = safeRead(dir, path);
      const curParsed = current === null ? null : parseNoteFile(current);
      const curMarker = curParsed ? markerOf(curParsed.fm) : null;
      // Archived here: keep the marker already in the file (whoever wrote it first), else write ours. Live here: keep another
      // computer's marker while the text is the same (we kept the note live on purpose, or restored it only here); drop it when
      // the text changed (a real edit wins) or when the marker is ours (we restored it: the restore travels).
      const marker: Marker | null = note.archived_at
        ? (curMarker ?? { at: note.archived_at, by: self })
        : curMarker && curMarker.by !== self && contentHash(fileContent(curParsed!, path, dir)) === hash
          ? curMarker
          : null;
      const text = renderNoteFile(note, identity, { distrusted: marked.has(note.id), foreign: identity.origin !== self, files: files.get(note.id), marker, onDisk: curParsed && contentHash(fileContent(curParsed, path, dir)) === hash ? curParsed.fm : undefined });
      if (current === text) {
        store.setSyncBase(note.id, hash);
        unchanged++;
        continue;
      }
      if (current !== null) {
        const onDisk = contentHash(fileContent(curParsed!, path, dir));
        if (onDisk !== base && onDisk !== hash) {
          if (!opts.force) {
            skipped.push({ file: rel, detail: "file was edited since the last sync; import it first (or export with force)" });
            continue;
          }
          const saved = join(dir, ".conflicts", `${basename(path, ".md")}.overwritten.md`);
          safeWrite(dir, saved, current);
          skipped.push({ file: rel, detail: `overwritten (force); previous file saved to ${relative(dir, saved)}` });
        }
      }
      safeWrite(dir, path, text);
      store.setSyncBase(note.id, hash);
      written++;
    } catch (e) {
      skipped.push({ file: rel, detail: (e as Error).message });
    }
  }
  let removed = 0;
  if (opts.prune !== false) {
    for (const p of listNoteFiles(dir)) {
      if (keep.has(p)) continue;
      let raw: string;
      let parsed: ParsedFile;
      try {
        raw = readFileSync(p, "utf8");
        parsed = parseNoteFile(raw);
      } catch {
        continue;
      }
      if (!isOurFile(parsed)) continue; // never delete a file we didn't write
      if (opts.namespace && parsed.fm.namespace !== opts.namespace) continue;
      const origin = parsed.fm.origin as string;
      const id = parsed.fm.id as number;
      const localId = origin === self ? id : store.syncLookup(origin, id);
      const onDisk = contentHash(fileContent(parsed, p, dir));
      let stale: boolean;
      let tombstone = false; // A8: a deleted note's file is marked archived, not removed
      if (localId !== null && hiddenIds.has(localId)) {
        // The note is now hidden by the trust policy: its earlier file goes too, unless someone edited it.
        stale = onDisk === parsed.fm.hash || onDisk === store.syncBase(localId);
      } else if (localId !== null && exported.has(localId)) {
        // Old path of a renamed note: stale iff it holds what we last synced.
        const [base, hash] = exported.get(localId)!;
        stale = onDisk === base || onDisk === hash;
      } else if (origin === self && store.read(id) === null) { // gate-ok: existence check only (deleted here?)
        // Our own note, deleted here: stale iff nobody edited the file.
        stale = onDisk === parsed.fm.hash;
        tombstone = true;
      } else if (localId === null && origin !== self && store.syncDeleted(origin, id) !== undefined) {
        // Another machine's note, imported then deleted here: same rule,
        // against what this store last synced for it.
        stale = onDisk === (store.syncDeleted(origin, id) ?? parsed.fm.hash);
        tombstone = true;
      } else {
        continue; // another machine's file we never imported, or not ours to judge
      }
      const rel = relative(dir, p);
      // Our own tombstone (its body is blank, so it no longer matches the hash): done, nothing to say.
      if (tombstone && markerOf(parsed.fm)?.by === self) continue;
      if (!stale) {
        skipped.push({ file: rel, detail: "not pruned: file was edited since the last sync; import it first" });
        continue;
      }
      try {
        if (tombstone) {
          // A hard delete here reaches the other computers as an archive (never a delete): same file, plus the marker, with
          // the body blanked: a hard delete is how a person takes text (a pasted secret) out, so it must leave the folder too.
          // The other computers apply the empty text, then archive (their history keeps the old text, as for any edit).
          if (markerOf(parsed.fm)) continue;
          const markedText = addMarker(raw, { at: new Date().toISOString(), by: self });
          if (markedText === null) continue;
          safeWrite(dir, p, markedText.slice(0, markedText.indexOf("\n---\n", 3) + 5));
          written++;
          continue;
        }
        refuseSymlinks(dir, p);
        assertInsideRoot(dir, p);
        rmSync(p);
        removed++;
      } catch (e) {
        skipped.push({ file: rel, detail: (e as Error).message });
      }
    }
  }
  // Device sync: this computer's label, so the others can show where a note came from (one small file per computer).
  try {
    const mp = join(dir, MACHINES_DIR, `${self}.txt`);
    const label = `${machineLabel(store)}\n`;
    if (safeRead(dir, mp) !== label) safeWrite(dir, mp, label);
  } catch (e) {
    skipped.push({ file: join(MACHINES_DIR, `${self}.txt`), detail: (e as Error).message });
  }
  return { dir, notes: notes.length, written, unchanged, removed, skipped };
}

export type ImportAction =
  | "created"
  | "updated"
  | "restored"
  | "unchanged"
  | "skipped"
  | "conflict"
  | "quarantined"
  | "rejected";

export interface ImportEntry {
  file: string;
  action: ImportAction;
  id?: number;
  detail?: string;
}

export interface ImportResult {
  dir: string;
  entries: ImportEntry[];
  counts: Record<ImportAction, number>;
  /** Files written by another store that went to quarantine (approve-first, or the linter) instead of going live. */
  foreignHeld: number;
  /** Notes edited on two computers: the newer text is live, the other waits as a held edit (a person picks). */
  disputes: number;
  /** A8 tombstones: notes archived here because another computer forgot them, notes kept live here (with why), and archived
   * notes brought back because the other computer restored or edited them. */
  archive: { archived: number; kept: number; restored: number; lines: string[] };
  /** Files that had no Monomem header: they were brought in as new notes and now have one (not in a dry run). */
  headerAdded: number;
  /** Those among them that name no writer (stamped with the importer, nothing else known). */
  noWriter: number;
  /** Reference ids (receipt, request_id ...) left out of a file's references: not an id, or looked like a secret. */
  refsLeftOut: Array<{ file: string; names: FileRefKey[]; why: RefLeftOut }>;
}

/**
 * Merge a directory of note files into the store (see the header for the
 * rules). `dryRun` reports what would happen without writing anything;
 * `allowMove` lets a file move a note to another namespace.
 */
export async function importMarkdown(
  store: Store,
  dir: string,
  opts: { dryRun?: boolean; allowMove?: boolean; /** For files that name no namespace themselves (default: their folder's name). */ namespace?: string } = {}
): Promise<ImportResult> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new ValidationError(`not a directory: ${dir}`);
  }
  const self = store.storeId();
  const dry = opts.dryRun === true;
  const entries: ImportEntry[] = [];
  let foreignHeld = 0;
  let headerAdded = 0;
  let noWriter = 0;
  const refsLeftOut: ImportResult["refsLeftOut"] = [];
  const conflictsDir = join(dir, ".conflicts");
  const saveConflict = (name: string, text: string): string => {
    const p = join(conflictsDir, name);
    if (!dry) safeWrite(dir, p, text);
    return relative(dir, p);
  };

  // Labels of the other computers that write this folder (shown on their notes).
  if (!dry) {
    let names: string[] = [];
    try {
      names = readdirSync(join(dir, MACHINES_DIR));
    } catch {
      /* none yet */
    }
    for (const nm of names) {
      const origin = nm.replace(/\.txt$/, "");
      if (!nm.endsWith(".txt") || !STORE_ID.test(origin) || origin === self) continue;
      try {
        const text = safeRead(dir, join(dir, MACHINES_DIR, nm));
        if (text !== null) rememberMachine(store, origin, text.slice(0, 200));
      } catch {
        /* only a label: a file that cannot be read never stops the import */
      }
    }
  }
  let disputes = 0;
  const keptAsIs = readFolderMap(store, folderMapKey(dir));
  const handled = readHandled(store);
  const handledBefore = JSON.stringify([...handled]);
  const archive: ImportResult["archive"] = { archived: 0, kept: 0, restored: 0, lines: [] };

  for (const file of listNoteFiles(dir)) {
    const rel = relative(dir, file);
    const push = (action: ImportAction, extra: Omit<ImportEntry, "file" | "action"> = {}): void => {
      entries.push({ file: rel, action, ...extra });
    };
    // Sync tools' conflict copies carry the same identity as the original;
    // importing both would let whichever sorts last win. Leave them to a human.
    if (CONFLICT_COPY.test(basename(file))) {
      push("skipped", { detail: "sync-tool conflict copy; merge it by hand" });
      continue;
    }
    let parsed: ParsedFile;
    try {
      parsed = parseNoteFile(readFileSync(file, "utf8"));
    } catch (e) {
      push("rejected", { detail: `unreadable: ${(e as Error).message}` });
      continue;
    }
    const { fm } = parsed;
    // The ids the file names for itself (receipt, task_id ...): a claim, kept with the note it becomes or already is.
    const fileRefs = fileRefsFrom(fm);
    refsLeftOut.push(...leftOutOf(rel, fileRefs));
    if (!isOurFile(parsed)) {
      const kept = keptAsIs[rel.split(sep).join("/")];
      if (kept) {
        push("skipped", { ...(kept[0] > 0 ? { id: kept[0] } : {}), detail: "it came in with --keep-files (or a --writer option), which leaves the file as it is; use the same command again to update it" });
        continue;
      }
    }
    const content = fileContent(parsed, file, dir);
    if (opts.namespace && !isOurFile(parsed) && !(typeof fm.namespace === "string" && fm.namespace.trim())) content.namespace = opts.namespace;
    const { namespace, title, body } = content;
    const fileHash = contentHash(content);
    const fmHash = typeof fm.hash === "string" ? fm.hash : null;
    // `origin: standup` and `id: 12` in someone's own header are not a Monomem identity.
    const origin = typeof fm.origin === "string" && STORE_ID.test(fm.origin) ? fm.origin : null;
    const originId = typeof fm.id === "number" && Number.isInteger(fm.id) ? fm.id : null;
    const hasIdentity = origin !== null && originId !== null;
    // Written by another store: its writer claims are unverified, and approve-first holds it like an agent's write.
    const foreign = origin !== null && origin !== self;
    const foreignOpts = foreign ? { holdForApproval: true, importedUnverified: true } : {};
    // A held create remembers where it came from, so approving it links the note and the next sync does not add it twice.
    const syncIdentity = foreign && hasIdentity ? { syncIdentity: { origin: origin!, id: originId! } } : {};

    let localId: number | null = null;
    if (hasIdentity) localId = origin === self ? originId : store.syncLookup(origin!, originId!);
    const local = localId !== null ? store.read(localId) : null; // gate-ok: import merge-base lookup: compares hashes, returns nothing to a caller
    // A file may only claim a note of this store that this store exported or
    // merged; otherwise any dropped-in file could overwrite any local note.
    if (local && origin === self && store.syncBase(local.id) === null) {
      // This store's own daily readable copy: still not brought in, and "one way" says more than "never exported".
      if (isPlainCopyFile(parsed)) push("skipped", { id: local.id, detail: PLAIN_COPY_FILE });
      else push("rejected", { detail: `claims note #${local.id} of this store, which this store never exported` });
      continue;
    }
    // Merge base: what THIS store last synced for the note; the file's own
    // front-matter hash only when this store has never synced it (another
    // machine's export carries that machine's base, not ours).
    const baseHash = (local ? store.syncBase(local.id) : null) ?? fmHash;
    // Our own hard-delete tombstone (blank body) is not an edit: it must not bring the deleted note back here.
    const ownTomb = local === null && markerOf(fm)?.by === self;
    const fileChanged = !ownTomb && (baseHash === null || fileHash !== baseHash);
    const remember = (id: number, hash: string): void => {
      if (!dry) store.setSyncBase(id, hash);
    };
    // 1.5.0 (U-11): `pinned: true` in the file pins the note here. A pin only adds protection: a file never unpins, and never
    // pins a note that still needs a human confirm (pinning is a confirm; a file is not a person), so taint and confirms stay.
    const carryPin = (n: NoteRecord | null): void => {
      if (dry || fm.pinned !== true || !n || n.pinned || needsHumanConfirm(n)) return;
      store.setPinned(n.id, true);
    };

    // Run a store write, mapping linter / validation outcomes to entries.
    const attempt = async (
      fn: () => NoteRecord | null,
      ok: ImportAction,
      detail?: string
    ): Promise<void> => {
      if (local && namespace !== local.namespace && !opts.allowMove) {
        push("rejected", {
          id: local.id,
          detail: `file moves note #${local.id} from namespace "${local.namespace}" to "${namespace}"; allow moves to apply it`,
        });
        return;
      }
      if (dry) {
        push(ok, { ...(local ? { id: local.id } : {}), detail: detail ? `${detail} (dry run)` : "dry run" });
        return;
      }
      // Re-importing content already held for review must not queue it again.
      const held = store.pendingQuarantineId(namespace, title, body, content.tags);
      if (held !== null) {
        if (foreign) foreignHeld++;
        push("quarantined", { detail: `already held (held write #${held})` });
        return;
      }
      // An older held create of this same origin note (the file was edited again before anyone approved it) is
      // replaced by this write, so approving cannot make two copies.
      const stale = !local && foreign && hasIdentity ? store.pendingSyncCreateIds(origin!, originId!) : [];
      const dropStale = (): string => {
        for (const q of stale) store.rejectQuarantine(q);
        return stale.length ? `; replaces held #${stale.join(", #")}` : "";
      };
      try {
        const n = fn();
        if (!n) {
          push("skipped", { detail: "note vanished during import" });
          return;
        }
        const replaced = dropStale();
        keepFileRefs(store, n.id, fileRefs.refs);
        await maybeEmbed(store, n);
        remember(n.id, contentHash(n));
        carryPin(n);
        push(ok, { id: n.id, ...(detail || replaced ? { detail: (detail ?? ok) + replaced } : {}) });
      } catch (e) {
        if (e instanceof QuarantinedError) {
          if (foreign) foreignHeld++;
          push("quarantined", { detail: `held write #${e.quarantineId}: ${e.message}${dropStale()}` });
        } else if (e instanceof ValidationError) {
          push("rejected", { detail: e.message });
        } else {
          throw e;
        }
      }
    };
    // Who wrote it: a file of ours says so in `origin_writer`; any other file may use a common field (`writer`, `author`, ...).
    const claim = hasIdentity
      ? typeof fm.origin_writer === "string" && fm.origin_writer.trim()
        ? { writer: fm.origin_writer.trim().slice(0, 200), names: [...claimNames(fm.origin_writer), ...touchedBy(fm)] }
        : { writer: undefined, names: touchedBy(fm) }
      : headerClaim(fm);
    const createFrom = (): NoteRecord => {
      // importMarkdown is a LOCAL, admin-trust path (CLI only; no token can
      // reach it), so a restore from files must bring back tasks, handoffs
      // and legacy notes tagged `task`. Approvals never travel by file.
      const n = store.create(
        {
          namespace,
          title,
          body,
          tags: importTags(content.tags),
          source: typeof fm.source === "string" ? fm.source : undefined,
          created_at: !hasIdentity ? headerDate(fm, "created") : typeof fm.created_at === "string" ? fm.created_at : undefined,
          // A labelled note keeps its label when a file brings it back; no label in the file = the default.
          ...(fm.sensitivity !== undefined ? { sensitivity: String(fm.sensitivity) } : {}),
        },
        {
          updatedAt: !hasIdentity ? headerDate(fm, "updated") : typeof fm.updated_at === "string" ? fm.updated_at : undefined,
          // The file's writer claim is displayed, never trusted: the note is stamped with who imported it.
          // A claim can only ADD taint: the names it gives also go into merged_from_writers, so a
          // distrusted writer's note does not become a trusted one by passing through a vault.
          ...(claim ? { importedWrittenBy: claim.writer, importedCreatedBy: "creator" in claim ? claim.creator : undefined, mergedFromWriters: claim.names } : {}),
          // A captured row (observation / summary) comes back as one, with its files and session.
          ...captureFieldsOf(fm),
          ...foreignOpts,
          ...syncIdentity,
          ...(hasIdentity && origin !== self ? { syncLink: { origin: origin!, id: originId! } } : {}), // r8: linked inside create's transaction
        }
      );
      store.restoreCaptureLinks(n, fm.files);
      // Kept before the file is written back below, which then carries them (a header without them would read as none).
      keepFileRefs(store, n.id, fileRefs.refs);
      // A hand-written file, or one restoring a note deleted here (which
      // got a new id), gets the note's identity written back, so the next
      // import updates this note instead of creating it again. A note from another origin was linked above, atomically with it.
      const withRefs = Object.keys(fileRefs.refs).length ? { ...n, file_refs: fileRefs.refs } : n;
      if (!(hasIdentity && origin !== self)) safeWrite(dir, file, renderNoteFile(withRefs, { origin: self, id: n.id }, { files: store.noteFiles([n.id]).get(n.id) }));
      return n;
    };

    // Another machine's note this store imported and then deleted: a local
    // delete, not a new note -- only an edit made since brings it back.
    const deletedBase = hasIdentity && origin !== self && localId === null ? store.syncDeleted(origin!, originId!) : undefined;
    if (deletedBase !== undefined) {
      const base = deletedBase ?? fmHash;
      if (!ownTomb && (base === null || fileHash !== base)) await attempt(createFrom, "restored", "note was deleted here but the file was edited");
      else push("skipped", { detail: "note was deleted in this store" });
      continue;
    }

    if (!local) {
      if (hasIdentity && origin === self) {
        // Deleted in this store after the export.
        if (fileChanged) await attempt(createFrom, "restored", "note was deleted here but the file was edited");
        else push("skipped", { detail: "note was deleted in this store" });
      } else if (markerOf(fm)) {
        // Forgotten on another computer before this one ever had it: not brought in.
        push("skipped", { detail: "archived on another computer; not brought in" });
      } else {
        await attempt(createFrom, "created", !hasIdentity && claim ? `writer: ${printable(claim.writer, 80)} (claimed by the file)` : undefined);
        if (!hasIdentity && entries.at(-1)?.action === "created") {
          headerAdded++;
          if (!claim) noWriter++;
        }
      }
      continue;
    }

    const wasArchived = !!local.archived_at;
    const localHash0 = contentHash(local);
    const mergeLocal = async (): Promise<void> => {
      const localHash = contentHash(local);
      carryPin(local); // metadata, not content: applies whichever side's text wins below
      if (localHash === fileHash) {
        remember(local.id, localHash);
        if (!dry) keepFileRefs(store, local.id, fileRefs.refs); // the same text: the file may still give (other) references
        // Same text, but the other computer may know another name behind it. A pinned note is left as the person pinned it.
        // So is a note of this store: whoever changed its text elsewhere is learned with that text (applyFile).
        if (!dry && foreign && !local.pinned && claim?.names.length) addWriterClaims(store, local.id, { names: claim.names });
        push("unchanged", { id: local.id });
        return;
      }
      const localChanged = baseHash === null || localHash !== baseHash;
      const applyFile = (): NoteRecord | null => {
        return store.update(
          local.id,
          { namespace, title, body, tags: importTags(content.tags, local.tags) },
          // The edit keeps the time the file says it was written (never earlier than ours): stamping it with the import time
          // made both computers rewrite the file's updated_at on every sync, one commit each, forever.
          { ifRev: local.rev, ...(typeof fm.updated_at === "string" ? { writtenAt: fm.updated_at } : {}), ...foreignOpts, ...syncIdentity, ...(claim?.names.length ? { alsoTouchedBy: claim.names } : {}) }
        );
      };

      if (!fileChanged) {
        push("skipped", { id: local.id, detail: "store has a newer version" });
        return;
      }
      if (!localChanged) {
        await attempt(applyFile, "updated");
        return;
      }
      // Both sides changed: newer wins (front-matter updated_at only; mtime is
      // rewritten by sync tools), the loser is preserved.
      const fileTime = typeof fm.updated_at === "string" ? Date.parse(fm.updated_at) || 0 : 0;
      const localTime = Date.parse(local.updated_at) || 0;
      const stem = basename(file, ".md");
      try {
        if (fileTime > localTime) {
          const saved = saveConflict(
            `${stem}.store-rev${local.rev}.md`,
            renderNoteFile(local, hasIdentity ? { origin: origin!, id: originId! } : { origin: self, id: local.id })
          );
          await attempt(applyFile, "conflict", `file was newer and won; store version saved to ${saved}`);
          // A dispute, not a silent overwrite: this computer's text waits as a held edit, so a person can pick it back.
          const after = dry ? null : store.read(local.id); // gate-ok: local operator path, nothing returned to a caller
          if (after && contentHash(after) === fileHash) disputes += holdOtherVersion(store, after, { namespace: local.namespace, title: local.title, body: local.body, tags: local.tags }, false);
        } else {
          const saved = saveConflict(`${stem}.file.md`, readFileSync(file, "utf8"));
          // The file's version is now preserved and "seen": until the store
          // exports again (or the file is edited again) the store keeps winning.
          remember(local.id, fileHash);
          if (!dry) disputes += holdOtherVersion(store, local, { namespace: local.namespace, title, body, tags: importTags(content.tags, local.tags) }, foreign, claim?.names);
          push("conflict", { id: local.id, detail: `store was newer and won; file version saved to ${saved}` });
        }
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        push("rejected", { id: local.id, detail: `conflict not resolved: ${e.message}` });
      }
    };
    await mergeLocal();
    if (!dry) {
      try {
        applyMarker(store, { id: local.id, wasArchived, hashBefore: localHash0, fileHash, marker: markerOf(fm), self, handled, archive, rel });
      } catch (e) {
        if (!(e instanceof ValidationError)) throw e;
        archive.lines.push(`${rel}: archive marker not applied: ${e.message}`);
      }
    }
  }

  const counts = {
    created: 0,
    updated: 0,
    restored: 0,
    unchanged: 0,
    skipped: 0,
    conflict: 0,
    quarantined: 0,
    rejected: 0,
  } as Record<ImportAction, number>;
  for (const e of entries) counts[e.action]++;
  if (!dry && JSON.stringify([...handled]) !== handledBefore) writeHandled(store, handled);
  return { dir, entries, counts, foreignHeld, archive, disputes, headerAdded, noWriter, refsLeftOut };
}
