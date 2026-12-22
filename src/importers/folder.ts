// `monomem import --dir <folder> --keep-files | --writer <name> | --writer-from folder|git | --writer-field <field>`: bring an
// existing folder of notes in, with who wrote each one, and never write to the folder.
//
// This is not the sync folder (sync.ts): that one writes a Monomem header into each file so both sides can keep merging. Here the
// files belong to the person and their other tools, so what the files became is remembered in the database instead: path -> note
// id, the file's text hash, and the text hash both had when they last agreed. Running it again brings in new files, updates a note
// whose file changed, and leaves alone a note that was edited, archived or deleted here.
//
// The writer shown is the first of: the file's own header, --writer-from, --writer. The names of the header AND of --writer-from
// all join the note's writer set, so a line in a file cannot hide the folder or the commit it came from. All of them are claims
// (sync/writers.ts). A file that names nobody comes in too, and the report counts it.
import { createHash } from "node:crypto";
import { closeSync, constants as fsc, existsSync, fstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { QuarantinedError, ValidationError, type NoteRecord, type Store } from "../store.js";
import { normDir } from "../git-trail.js";
import { stripImportTrust } from "../import-trust.js";
import { lintContent } from "../lint.js";
import { isManagedTag } from "../reserved-tags.js";
import { maybeEmbed } from "../search-service.js";
import { checkNames, checkSizes } from "../security.js";
import { quarantineWrite } from "../store/quarantine.js";
import { addWriterClaims, heldClaims, noteIdsByTitle, saveHeldClaims, takeHeldNote, titleKey } from "../store/writer-claims.js";
import { contentHash } from "../sync-hash.js";
import { claimOf, hasField, headerClaim, headerDate, type WriterClaim } from "../sync/writers.js";
import { CONFLICT_COPY, fileContent, isOurFile, parseNoteFile } from "../sync.js";
import { ORIGIN_DECLARED, ORIGIN_PREFIX } from "../taint.js";
import { gitPathKey, gitWriters } from "./git-writers.js";

export const WRITER_SOURCES = ["folder", "git"] as const;
export type WriterSource = (typeof WRITER_SOURCES)[number];

export interface FolderOptions {
  dryRun?: boolean;
  /** For files that name no writer in any other way. */
  writer?: string;
  /** `folder`: the first folder below `dir` is the writer's name. `git`: who committed the file. */
  writerFrom?: WriterSource;
  /** One more header field to look for the writer in. */
  writerField?: string;
  /** For files whose header names no namespace (default: the folder's name). */
  namespace?: string;
  /** Mark every new note as outside content: unconfirmed until a person confirms it. */
  outside?: boolean;
}

export type FolderAction = "created" | "updated" | "unchanged" | "skipped" | "conflict" | "quarantined" | "rejected";

export interface FolderEntry {
  file: string;
  action: FolderAction;
  id?: number;
  detail?: string;
  /** Who the file (or its folder, its git history, --writer) says wrote it. A claim. */
  claimedWriter?: string;
}

export interface FolderResult {
  dir: string;
  entries: FolderEntry[];
  counts: Record<FolderAction, number>;
  /** Claimed writer -> how many files. Files that were skipped or rejected are not counted. */
  writers: Record<string, number>;
  /** Files among those that name no writer. */
  noWriter: number;
  /** Notes that were already here and got a writer's name (or a corrected one) on this run. */
  writersAdded: number;
  /** Review, task and capture marks found in tags and left out (only a person or Monomem sets them). */
  tagsLeftOut: number;
  /** What the folder holds that was not read: other kinds of files, dot folders and node_modules, links. */
  notRead: { files: number; folders: number; links: number };
  /** --writer-field: no file had that field. */
  fieldNotFound?: true;
  /** `--writer-from git` in a shallow clone: the names come from part of the history. */
  shallowHistory?: true;
}

/**
 * What one file became: the note's id (minus the held write's id while it is only held), the file's text hash when it was last
 * looked at, and the text hash the file and the note last had in common. `hold`: the held write with the file's newer text.
 */
type Entry = [id: number, file: string, base: string, hold?: number];
type Known = Record<string, Entry>;

const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 100_000;
const SAVE_EVERY_MS = 5000;
/** Text only: the namespace a file ends up in depends on the options of the run, not on the file. */
const textHash = (c: { title: string; body: string; tags: string[] }): string => contentHash({ namespace: "", title: c.title, body: c.body, tags: c.tags.filter((t) => !t.startsWith(ORIGIN_PREFIX)) });
const mapKey = (dir: string): string => `import_folder:${createHash("sha256").update(normDir(dir)).digest("hex").slice(0, 16)}`;

function readKnown(store: Store, key: string): Known {
  const out = Object.create(null) as Known;
  try {
    for (const [k, e] of Object.entries(JSON.parse(store.getMeta(key) ?? "{}") as Record<string, unknown>)) {
      if (Array.isArray(e) && typeof e[0] === "number" && typeof e[1] === "string" && typeof e[2] === "string") out[k] = e as Entry;
    }
  } catch {
    /* damaged: files are matched by their text instead (twinOf) */
  }
  return out;
}

/** Every .md file below `root`, at any depth. Dot folders, node_modules and links are not entered, and counted. */
function walk(root: string): { files: string[]; notRead: FolderResult["notRead"]; unreadable: string[] } {
  const out = { files: [] as string[], notRead: { files: 0, folders: 0, links: 0 }, unreadable: [] as string[] };
  const go = (dir: string): void => {
    let list: import("node:fs").Dirent[];
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      out.unreadable.push(dir);
      return;
    }
    for (const e of list) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) out.notRead.links++;
      else if (e.isDirectory()) {
        if (e.name === ".git") continue;
        if (e.name.startsWith(".") || e.name === "node_modules") out.notRead.folders++;
        else go(p);
      } else if (!e.isFile()) continue;
      else if (/\.md$/i.test(e.name) && !e.name.startsWith(".")) out.files.push(p);
      else out.notRead.files++;
      if (out.files.length > MAX_FILES) throw new ValidationError(`more than ${MAX_FILES} .md files in ${root}; point --dir at a smaller folder`);
    }
  };
  go(root);
  out.files.sort();
  return out;
}

/** The file's text and time; refused when it became a link since the folder was listed, or is too big. */
function readNote(file: string): { text: string; mtime: string } {
  const fd = openSync(file, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0));
  try {
    const st = fstatSync(fd);
    if (st.size > MAX_BYTES) throw new Error(`larger than ${MAX_BYTES / 1024 / 1024} MiB; split it`);
    return { text: readFileSync(fd, "utf8"), mtime: new Date(Math.min(st.mtimeMs, Date.now())).toISOString() };
  } finally {
    closeSync(fd);
  }
}

export async function importFolder(store: Store, dir: string, opts: FolderOptions = {}): Promise<FolderResult> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new ValidationError(`not a directory: ${dir}`);
  const dry = opts.dryRun === true;
  const root = realpathSync(dir);
  const fallback = opts.writer === undefined ? null : claimOf([opts.writer]);
  if (opts.writer !== undefined && !fallback) throw new ValidationError("--writer needs a name");
  const found = walk(root);
  const relOf = (file: string): string => relative(root, file).split(sep).join("/");
  const present = new Set(found.files.map(relOf));
  const git = opts.writerFrom === "git" ? await gitWriters(root, new Set([...present].map(gitPathKey))) : null;

  const key = mapKey(root);
  const known = readKnown(store, key);
  /** Note -> the file it stands for. Two files with the same text are two notes: each has its own writer and its own later edits. */
  const fileOf = new Map<number, string>();
  /** Text hash -> an entry whose file is gone: the file was moved or renamed. */
  const gone = new Map<string, string>();
  for (const [rel, e] of Object.entries(known)) {
    if (!present.has(rel)) gone.set(e[1], rel);
    else if (e[0] > 0) fileOf.set(e[0], rel);
  }
  let changed = false;
  let savedAt = Date.now();
  const save = (): void => {
    if (changed && !dry) store.setMeta(key, JSON.stringify(known));
    changed = false;
    savedAt = Date.now();
  };
  const remember = (rel: string, e: Entry): void => {
    known[rel] = e; // in a dry run too: nothing is saved then, and later files of the same run are judged as in a real one
    if (e[0] > 0) fileOf.set(e[0], rel);
    changed = true;
    if (Date.now() - savedAt > SAVE_EVERY_MS) save();
  };

  const entries: FolderEntry[] = found.unreadable.map((p) => ({ file: relOf(p) || ".", action: "rejected" as const, detail: "this folder cannot be read" }));
  const writers = Object.create(null) as Record<string, number>;
  let [noWriter, writersAdded, tagsLeftOut, fieldSeen] = [0, 0, 0, false];

  /** A live or archived note with this very text that no file here stands for yet (the import was cut short, or the folder moved). */
  let titles: Map<string, number[]> | null = null;
  const twinOf = (namespace: string, title: string, hash: string): NoteRecord | null => {
    titles ??= noteIdsByTitle(store);
    for (const id of titles.get(titleKey(namespace, title)) ?? []) {
      if (fileOf.has(id)) continue;
      const n = store.read(id); // gate-ok: local operator import: compares text, returns nothing to a caller
      if (n && textHash(n) === hash) return n;
    }
    return null;
  };

  /** The file changed again while its earlier version waited for a person: only the newest one waits. */
  const dropHold = (e: Entry, noteId: number): void => {
    if (!dry && e[3] && store.getQuarantine(e[3])?.target_id === noteId) store.rejectQuarantine(e[3]);
  };
  /** Anything held at all? Then a file may already wait there under another path. */
  let queue = store.listQuarantine().length > 0;

  const one = async (file: string): Promise<void> => {
    const rel = relOf(file);
    let claim: WriterClaim | null = null;
    const push = (action: FolderAction, extra: { id?: number; detail?: string } = {}): void => {
      entries.push({ file: rel, action, ...(extra.id ? { id: extra.id } : {}), ...(extra.detail ? { detail: extra.detail } : {}), ...(claim ? { claimedWriter: claim.writer } : {}) });
      if (action === "skipped" || action === "rejected") return;
      if (claim) writers[claim.writer] = (writers[claim.writer] ?? 0) + 1;
      else noWriter++;
    };
    if (CONFLICT_COPY.test(basename(file))) return push("skipped", { detail: "sync-tool conflict copy; merge it by hand" });
    let read: { text: string; mtime: string };
    try {
      read = readNote(file);
    } catch (e) {
      return push("rejected", { detail: `not read: ${(e as Error).message}` });
    }
    const parsed = parseNoteFile(read.text);
    const { fm } = parsed;
    if (isOurFile(parsed)) return push("skipped", { detail: "it already has a Monomem header (from an export or a plain `import --dir`); plain `monomem import --dir` reads it" });

    const folders = rel.split("/").slice(0, -1);
    const byFolder = opts.writerFrom === "folder" ? claimOf([folders.shift() ?? ""]) : null;
    const byGit = git?.files.get(gitPathKey(rel));
    const said = headerClaim(fm, opts.writerField);
    if (opts.writerField && hasField(fm, opts.writerField)) fieldSeen = true;
    const shown = said ?? byFolder ?? byGit?.claim ?? fallback;
    if (shown) claim = { ...shown, names: [...new Set([...(byFolder?.names ?? []), ...(byGit?.claim.names ?? []), ...shown.names])] };
    const raw = fileContent(parsed, file, root);
    const named = typeof fm.namespace === "string" && fm.namespace.trim() !== "";
    const namespace = named ? raw.namespace : opts.namespace || folders[0] || "default";
    // Marks only a person or Monomem itself may set (reviewed, task, obs.*) do not come in from someone else's file.
    const tags = (stripImportTrust({ tags: raw.tags }).tags as string[]).filter((t) => !isManagedTag(t) && !t.startsWith(ORIGIN_PREFIX));
    const { title, body } = raw;
    const outside = opts.outside === true || raw.tags.some((t) => t.startsWith(ORIGIN_PREFIX));
    tagsLeftOut += raw.tags.filter((t) => !tags.includes(t) && !t.startsWith(ORIGIN_PREFIX)).length;
    const hash = textHash({ title, body, tags });

    const unchanged = (n: NoteRecord, detail?: string): void => {
      const added = claim && !n.pinned && addWriterClaims(store, n.id, claim, { dry, correct: true });
      if (added) writersAdded++;
      push("unchanged", { id: n.id, detail: [detail, added ? `${n.imported_written_by ? "writer corrected" : "writer's name added"}` : ""].filter(Boolean).join("; ") });
    };

    // What this file became earlier. A file that was moved or renamed since is known by its text.
    let before: Entry | undefined = known[rel];
    const from = before ? undefined : gone.get(hash);
    if (from !== undefined) {
      before = known[from];
      gone.delete(hash);
      delete known[from];
      remember(rel, before);
    }
    const flags = lintContent({ title, body, tags });
    if (before && before[0] < 0) {
      const q = -before[0];
      if (store.getQuarantine(q)) {
        if (before[1] === hash) {
          if (claim && !dry && !heldClaims(store, q).writer) saveHeldClaims(store, q, { ...claim, track: true });
          return push("quarantined", { detail: `already held (held write #${q})` });
        }
        if (!dry) store.rejectQuarantine(q); // the file changed while it waited: its new text takes the old one's place
        before = undefined;
      } else {
        const id = takeHeldNote(store, q, dry);
        if (id === null && before[1] === hash) return push("skipped", { detail: "it was held earlier and you did not approve it" });
        if (id === null) before = undefined;
        else remember(rel, (before = [id, before[1], before[1]]));
      }
    }
    const local = before ? store.read(before[0]) : null; // gate-ok: local operator import: compares text, returns nothing to a caller
    if (before && !local && before[1] === hash) return push("skipped", { detail: "you deleted this note here; the file has not changed since" });
    if (local && before) {
      if (before[1] === hash) return unchanged(local);
      if (local.archived_at) return push("skipped", { id: local.id, detail: `the file changed, but its note is archived here; bring it back with: monomem restore ${local.id}` });
      const now = textHash(local);
      if (now === hash) {
        remember(rel, [local.id, hash, hash]);
        return unchanged(local);
      }
      // The note differs from what the file had both when they last agreed and when the file was last looked at: it was edited here.
      const editedHere = now !== before[2] && now !== before[1];
      if (editedHere && hash === before[2]) {
        // The file is back at the text both had: only the note was edited.
        dropHold(before, local.id);
        remember(rel, [local.id, hash, hash]);
        return unchanged(local);
      }
      if (editedHere || local.pinned) {
        // The note stays, and the file's text waits for a person. Nothing is overwritten unseen.
        const secret = flags.find((f) => f.category === "secret");
        const bad = secret ? `it looks like it holds a secret (${secret.label})` : checkSizes({ title, body, tags });
        if (bad) return push("rejected", { id: local.id, detail: bad });
        let hold: number | undefined;
        dropHold(before, local.id);
        if (!dry) {
          queue = true;
          hold = quarantineWrite(store, {
            op: "update", targetId: local.id, ifRev: local.rev, namespace: local.namespace, title, body, tags: outside ? [...tags, ORIGIN_DECLARED] : tags, importedUnverified: true, claims: { names: claim?.names },
            findings: [{ category: "approval", label: editedHere ? "the note and its file were both edited: this is the file's version (approve to use it)" : "the note is pinned and its file changed: this is the file's version (approve to use it)", field: "body" }, ...flags],
          });
        }
        remember(rel, hold ? [local.id, hash, before[2], hold] : [local.id, hash, before[2]]);
        return push("conflict", { id: local.id, detail: `${editedHere ? "the note was edited here too" : "the note is pinned"}, so it stays; the file's version is held for you (monomem review held)` });
      }
    }

    if (!local) {
      const held = queue ? store.pendingQuarantineId(namespace, title, body, tags) : null;
      if (held !== null) return push("quarantined", { detail: `already held (held write #${held})` });
      const twin = twinOf(namespace, title, hash);
      if (twin) {
        // Not a note an import made: it is someone's own, and a file with the same words does not get to say who wrote it.
        if (!twin.imported_unverified) return push("skipped", { id: twin.id, detail: "a note with this very text is already here" });
        remember(rel, [twin.id, hash, hash]);
        if (twin.archived_at) return push("skipped", { id: twin.id, detail: `the same note is archived here; bring it back with: monomem restore ${twin.id}` });
        return unchanged(twin, "the same note is already here");
      }
    }
    const action = local ? "updated" : "created";
    if (dry) {
      const bad = checkSizes({ title, body, tags }) ?? checkNames({ namespace, tags });
      if (bad) return push("rejected", { detail: bad });
      const why = [...new Set(flags.map((f) => f.category))];
      return push(action, { id: local?.id, detail: why.length ? `the memory linter may hold or refuse it (${why.join(", ")})` : undefined });
    }
    try {
      const updated = headerDate(fm, "updated") ?? byGit?.updated ?? read.mtime;
      const created = headerDate(fm, "created") ?? byGit?.created ?? updated;
      const n = local
        ? store.update(local.id, { title, body, tags, ...(outside ? { outside: true } : {}) }, { ifRev: local.rev, importedUnverified: true, alsoTouchedBy: claim?.names })
        : store.create(
            {
              namespace, title, body, tags, created_at: created,
              source: typeof fm.source === "string" && fm.source.trim() ? fm.source : `file:${rel}`.slice(0, 200), // which file it was: an audit note stays findable beside what it audited
              ...(fm.sensitivity !== undefined ? { sensitivity: String(fm.sensitivity) } : {}),
              ...(outside ? { outside: true } : {}),
            },
            { updatedAt: created > updated ? created : updated, importedUnverified: true, importedWrittenBy: claim?.writer, importedCreatedBy: claim?.creator, mergedFromWriters: claim?.names }
          );
      if (!n) return push("skipped", { detail: "the note was deleted during the import" });
      if (local && claim) addWriterClaims(store, n.id, claim, { correct: true });
      await maybeEmbed(store, n);
      remember(rel, [n.id, hash, hash]);
      push(action, { id: n.id });
    } catch (e) {
      if (e instanceof QuarantinedError) {
        queue = true;
        if (!local) saveHeldClaims(store, e.quarantineId, { ...claim, track: true });
        remember(rel, local && before ? [local.id, hash, before[2], e.quarantineId] : [-e.quarantineId, hash, hash]);
        push("quarantined", { detail: e.message });
      } else if (e instanceof ValidationError) push("rejected", { detail: e.message });
      else throw e;
    }
  };

  try {
    for (const file of found.files) await one(file);
  } finally {
    save(); // an interrupted run keeps what it already brought in
  }
  const counts: Record<FolderAction, number> = { created: 0, updated: 0, unchanged: 0, skipped: 0, conflict: 0, quarantined: 0, rejected: 0 };
  for (const e of entries) counts[e.action]++;
  return {
    dir, entries, counts, writers, noWriter, writersAdded, tagsLeftOut, notRead: found.notRead,
    ...(opts.writerField && !fieldSeen && found.files.length ? { fieldNotFound: true as const } : {}),
    ...(git?.shallow ? { shallowHistory: true as const } : {}),
  };
}
