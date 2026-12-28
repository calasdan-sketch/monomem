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
import { closeSync, constants as fsc, existsSync, fstatSync, openSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { NoteUnreadableError, QuarantinedError, ValidationError, type NoteRecord, type Store } from "../store.js";
import { stripImportTrust } from "../import-trust.js";
import { lintContent } from "../lint.js";
import { NEVER_SHOW_TAG, isManagedTag } from "../reserved-tags.js";
import { maybeEmbed } from "../search-service.js";
import { checkNames, checkSizes } from "../security.js";
import { DEFAULT_SENSITIVITY, parseSensitivity, sensitivityRank } from "../sensitivity.js";
import { heldCount } from "../store/chat-feed.js";
import { quarantineWrite } from "../store/quarantine.js";
import { cleanNoteText } from "../store/write-receipt.js";
import { addWriterClaims, capClaim, forgetHeld, heldOutcome, holdIsFrom, mergeHeldClaims, noteIdsByTitle, titleKey } from "../store/writer-claims.js";
import { contentHash } from "../sync-hash.js";
import { folderMapKey, readFolderMap, type FolderMapEntry as Entry } from "../sync/folder-map.js";
import { claimOf, hasField, headerClaim, headerDate, type WriterClaim } from "../sync/writers.js";
import { fileRefsFrom, keepFileRefs, leftOutOf, type FileRefKey, type FileRefs, type RefLeftOut } from "../store/file-refs.js";
import { CONFLICT_COPY, fileContent, isOurFile, isPlainCopyFile, parseNoteFile, PLAIN_COPY_FILE } from "../sync.js";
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
  /** Files among those that name no writer, and whose note knows none from an earlier run either. */
  noWriter: number;
  /** Notes that were already here and got a writer's name (or a corrected one) on this run. */
  writersAdded: number;
  /** Review, task and capture marks found in tags and left out (only a person or Monomem sets them). */
  tagsLeftOut: number;
  /** What the folder holds that was not read: other kinds of files, dot folders and node_modules, links. */
  notRead: { files: number; folders: number; links: number };
  /** Files whose namespace (--namespace, or a line in the file) is not the one their note is already in: the note stays there. */
  otherNamespace: number;
  /** Files with more writers than a note keeps: the oldest were left out (never one that a distrust rule names). */
  writersLeftOut: number;
  /** Too many notes to link to similar ones on the way: `monomem tidy edges` does it. */
  notLinked?: true;
  /** Reference ids (receipt, request_id ...) left out of a file's references: not an id, or looked like a secret. */
  refsLeftOut: Array<{ file: string; names: FileRefKey[]; why: RefLeftOut }>;
  /** --writer-field: no file had that field. */
  fieldNotFound?: true;
  /** `--writer-from git` in a shallow clone: the names come from part of the history. */
  shallowHistory?: true;
}

const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 100_000;
const SAVE_EVERY_MS = 30_000;
/** More held files than a person decides in one sitting: the rest waits for the next run instead of burying the queue. */
const MAX_HELD_PER_RUN = 500;
/** Linking notes to similar ones compares each with all: a bigger import leaves that to `monomem tidy edges`, like a JSON restore. */
const MAX_LINKED_INLINE = 2000;
/** Tags that say something about the note HERE (who checked it, whether to show it). A file neither sets nor clears them. */
const isLocalMark = (t: string): boolean => isManagedTag(t) || t === NEVER_SHOW_TAG || t.startsWith(ORIGIN_PREFIX) || stripImportTrust({ tags: [t] }).tags.length === 0;
const TOO_MANY_HELD = `${MAX_HELD_PER_RUN} files of this run are already held; decide those first (monomem review held), then import again`;
/** Text only: the namespace a file ends up in depends on the options of the run, not on the file. */
const textHash = (c: { title: string; body: string; tags: string[] }): string => contentHash({ namespace: "", title: c.title, body: c.body, tags: c.tags.filter((t) => !isLocalMark(t)) });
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

/** The file's text and time; refused when it, or a folder above it, became a link since the folder was listed, or it is too big. */
function readNote(root: string, file: string): { text: string; mtime: string } {
  const fd = openSync(file, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    const real = realpathSync(file);
    const way = relative(root, real);
    const now = statSync(real);
    if (!st.isFile() || way.startsWith("..") || isAbsolute(way) || now.ino !== st.ino) throw new Error("it changed place while the folder was read; import again");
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

  const key = folderMapKey(root);
  const known = readFolderMap(store, key);
  /** Note -> the file it stands for. Two files with the same text are two notes: each has its own writer and its own later edits. */
  const fileOf = new Map<number, string>();
  /** Entries whose file is gone, by text hash: the file was moved or renamed. */
  const gone = new Map<string, string[]>();
  for (const [rel, e] of Object.entries(known)) {
    if (!present.has(rel)) gone.set(e[1], [...(gone.get(e[1]) ?? []), rel]);
    else if (e[0] > 0) fileOf.set(e[0], rel);
  }
  const top = (rel: string): string => rel.split("/")[0];
  /** The entry this new path had before a move: the same text; of several, the one from the same first folder or with the same name. */
  const movedFrom = (rel: string, c: { title: string; body: string; tags: string[] }): string | undefined => {
    let old = (gone.get(textHash(c)) ?? []).filter((g) => known[g]);
    // A file with no title of its own is named after the file, so a rename changes its title too.
    // ponytail: compared one by one, so only while few files are gone; index by body hash if big reorganisations need it.
    if (!old.length && c.title === basename(rel, ".md") && gone.size <= 200) {
      old = [...gone.values()].flat().filter((g) => known[g] && known[g][1] === textHash({ ...c, title: basename(g, ".md") }));
    }
    return old.find((g) => top(g) === top(rel)) ?? old.find((g) => basename(g) === basename(rel)) ?? old[0];
  };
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
  const refsLeftOut: FolderResult["refsLeftOut"] = [];
  const writers = Object.create(null) as Record<string, number>;
  let [noWriter, writersAdded, tagsLeftOut, otherNamespace, writersLeftOut, heldNow, fieldSeen] = [0, 0, 0, 0, 0, 0, false];
  const notLinked = found.files.length > MAX_LINKED_INLINE;

  /** A live or archived note with this very text that no file here stands for yet, and the source this file would give it. */
  let titles: Map<string, number[]> | null = null;
  const twinOf = (namespace: string, title: string, hash: string, source: string): NoteRecord | null => {
    let other: NoteRecord | null = null;
    titles ??= noteIdsByTitle(store);
    for (const id of titles.get(titleKey(namespace, title)) ?? []) {
      if (fileOf.has(id)) continue;
      const n = store.read(id); // gate-ok: local operator import: compares text, returns nothing to a caller
      if (!n || textHash(n) !== hash) continue;
      if (n.imported_unverified && n.source === source) return n;
      other ??= n;
    }
    return other;
  };

  /** The file changed again while its earlier version waited for a person: only the newest one waits. */
  const dropHold = (e: Entry, noteId: number): void => {
    if (!dry && e[3] && store.getQuarantine(e[3])?.target_id === noteId) store.rejectQuarantine(e[3]);
  };
  /** Anything held at all? Then a file may already wait there under another path. */
  let queue = heldCount(store) > 0;
  /** Held writes that stand for a file of this folder. */
  const heldFor = new Set(Object.values(known).filter((e) => e[0] < 0).map((e) => -e[0]));
  const held = (): void => {
    queue = true;
    heldNow++;
    save(); // a person may decide it before this run ends, or after it is stopped
  };

  const one = async (file: string): Promise<void> => {
    const rel = relOf(file);
    let claim: WriterClaim | null = null;
    let note: NoteRecord | null = null; // the note this file already is
    let refs: FileRefs = {}; // the ids the file names for itself (receipt, task_id ...): a claim, kept with its note
    const push = (action: FolderAction, extra: { id?: number; detail?: string } = {}): void => {
      entries.push({ file: rel, action, ...(extra.id ? { id: extra.id } : {}), ...(extra.detail ? { detail: extra.detail } : {}), ...(claim ? { claimedWriter: claim.writer } : {}) });
      if (!dry && extra.id && (action === "created" || action === "updated" || action === "unchanged")) keepFileRefs(store, extra.id, refs);
      if (action === "skipped" || action === "rejected") return;
      if (claim) writers[claim.writer] = (writers[claim.writer] ?? 0) + 1;
      else if (!note?.imported_written_by) noWriter++;
    };
    if (CONFLICT_COPY.test(basename(file))) return push("skipped", { detail: "sync-tool conflict copy; merge it by hand" });
    let read: { text: string; mtime: string };
    try {
      read = readNote(root, file);
    } catch (e) {
      return push("rejected", { detail: `not read: ${(e as Error).message}` });
    }
    const parsed = parseNoteFile(read.text);
    const { fm } = parsed;
    if (isPlainCopyFile(parsed) && fm.origin === store.storeId()) return push("skipped", { detail: PLAIN_COPY_FILE });
    if (isOurFile(parsed)) return push("skipped", { detail: "it already has a Monomem header (from an export or a plain `import --dir`); plain `monomem import --dir` reads it" });
    const fromFile = fileRefsFrom(fm);
    refs = fromFile.refs;
    refsLeftOut.push(...leftOutOf(rel, fromFile));

    const folders = rel.split("/").slice(0, -1);
    const byFolder = opts.writerFrom === "folder" ? claimOf([folders.shift() ?? ""]) : null;
    const byGit = git?.files.get(gitPathKey(rel));
    const said = headerClaim(fm, opts.writerField);
    if (opts.writerField && hasField(fm, opts.writerField)) fieldSeen = true;
    const shown = said ?? byFolder ?? byGit?.claim ?? fallback;
    const raw = fileContent(parsed, file, root);
    const named = typeof fm.namespace === "string" && fm.namespace.trim() !== "";
    const namespace = named ? raw.namespace : opts.namespace || folders[0] || "default";
    // Marks only a person or Monomem itself may set (reviewed, task, obs.*) do not come in from someone else's file.
    const tags = raw.tags.filter((t) => t === NEVER_SHOW_TAG || !isLocalMark(t));
    const [title, body] = [raw.title, raw.body].map((x) => cleanNoteText(x).text); // as a note stores it, so both compare equal
    /** The file's tags, and the marks the note has here. */
    const withMarks = (n: NoteRecord): string[] => [...new Set([...tags, ...n.tags.filter((t) => isLocalMark(t) && !t.startsWith(ORIGIN_PREFIX))])];
    const outside = opts.outside === true || raw.tags.some((t) => t.startsWith(ORIGIN_PREFIX));
    tagsLeftOut += raw.tags.filter((t) => !tags.includes(t) && !t.startsWith(ORIGIN_PREFIX)).length;
    const hash = textHash({ title, body, tags });
    // Which file it was: an audit note stays findable beside what it audited.
    const source = (typeof fm.source === "string" && fm.source.trim() ? fm.source : `file:${rel}`).slice(0, 200);
    const label = fm.sensitivity === undefined ? undefined : parseSensitivity(String(fm.sensitivity));
    if (label === null) return push("rejected", { detail: `sensitivity: ${JSON.stringify(String(fm.sensitivity).slice(0, 40))} is not a label Monomem knows (public, internal, private)` });
    /** The file's label where it is stricter than the note's: a file can close a note further, never open it. */
    const stricter = (n: NoteRecord): typeof label => (label && sensitivityRank(label) > sensitivityRank(n.sensitivity ?? DEFAULT_SENSITIVITY) ? label : undefined);
    if (shown) {
      const firm = [...(byFolder?.names ?? []), ...(byGit ? [byGit.claim.writer, byGit.claim.creator ?? ""] : [])];
      const { cut, ...capped } = capClaim(store, namespace, { ...shown, names: [...(byFolder?.names ?? []), ...shown.names, ...(byGit?.claim.names ?? [])] }, firm);
      claim = capped;
      if (cut) writersLeftOut++;
    }

    const unchanged = async (n: NoteRecord, detail?: string): Promise<void> => {
      const added = claim && !n.pinned && addWriterClaims(store, n.id, claim, { dry, correct: true });
      if (added) writersAdded++;
      const close = n.pinned || n.archived_at ? undefined : stricter(n);
      const hide = !n.pinned && !n.archived_at && tags.includes(NEVER_SHOW_TAG) && !n.tags.includes(NEVER_SHOW_TAG);
      if ((close || hide) && !dry) {
        const now = store.update(n.id, { ...(close ? { sensitivity: close } : {}), ...(hide ? { tags: [...n.tags, NEVER_SHOW_TAG] } : {}) }, { ifRev: n.rev, keepWriter: true });
        if (now) await maybeEmbed(store, now);
      }
      if ((opts.namespace || named) && namespace !== n.namespace) otherNamespace++;
      const would = dry ? "would be " : "";
      const what = [detail, added ? (n.imported_written_by ? `writer ${would}corrected` : `writer's name ${would}added`) : "", close ? `${would}labelled ${close}, as the file says` : "", hide ? `${would}marked never-show, as the file says` : ""].filter(Boolean).join("; ");
      push(close || hide ? "updated" : "unchanged", { id: n.id, detail: what });
    };

    // What this file became earlier. A file that was moved or renamed since is known by its text.
    let before: Entry | undefined = known[rel];
    const from = before ? undefined : movedFrom(rel, { title, body, tags });
    let renamed = false; // the text is the same, only the title came from the old file name
    if (from !== undefined) {
      before = known[from];
      renamed = before[1] !== hash;
      delete known[from];
      remember(rel, before);
    }
    /** Not this file's any more: what comes next is judged as if the file were new. */
    const forget = (): void => {
      before = undefined;
      delete known[rel];
      changed = true;
    };
    if (before && before[0] < 0) {
      const q = -before[0];
      if (store.getQuarantine(q)) {
        if (before[1] === hash) {
          if (claim && !dry) mergeHeldClaims(store, q, { ...claim, track: true });
          return push("quarantined", { detail: `already held (held write #${q})` });
        }
        if (!dry) store.rejectQuarantine(q); // the file changed while it waited: its new text takes the old one's place
        forget();
      } else {
        const became = heldOutcome(store, q);
        if (became === "rejected" && (before[1] === hash || renamed)) {
          if (renamed) remember(rel, [before[0], hash, hash]);
          return push("skipped", { detail: "it was held earlier and you did not approve it" });
        }
        if (typeof became === "number") remember(rel, (before = [became, before[1], before[1]]));
        else forget(); // an older Monomem decided it: the note it became, if any, is found by its text below
        if (!dry) {
          save();
          forgetHeld(store, q);
        }
      }
    }
    const local = before ? store.read(before[0]) : null; // gate-ok: local operator import: compares text, returns nothing to a caller
    note = local;
    if (before && !local && (before[1] === hash || renamed)) {
      if (renamed) remember(rel, [before[0], hash, hash]);
      return push("skipped", { detail: "you deleted this note here; the file has not changed since" });
    }
    if (local && before) {
      if (before[1] === hash) return await unchanged(local);
      if (local.archived_at) return push("skipped", { id: local.id, detail: `the file changed, but its note is archived here; bring it back with: monomem restore ${local.id}` });
      if (before[3]) dropHold(before, local.id); // whatever the file says now, its earlier version no longer waits
      const now = textHash(local);
      if (now === hash) {
        remember(rel, [local.id, hash, hash]);
        return await unchanged(local);
      }
      // The note differs from what the file had both when they last agreed and when the file was last looked at: it was edited here.
      const editedHere = now !== before[2] && now !== before[1];
      if (editedHere && hash === before[2]) {
        // The file is back at the text both had: only the note was edited.
        remember(rel, [local.id, hash, hash]);
        return await unchanged(local);
      }
      if (editedHere || local.pinned) {
        // The note stays, and the file's text waits for a person. Nothing is overwritten unseen.
        const flags = lintContent({ title, body, tags });
        const secret = flags.find((f) => f.category === "secret");
        const bad = secret ? `it looks like it holds a secret (${secret.label})` : checkSizes({ title, body, tags }) ?? checkNames({ tags });
        if (bad) return push("rejected", { id: local.id, detail: bad });
        let hold: number | undefined;
        if (heldNow >= MAX_HELD_PER_RUN) return push("rejected", { id: local.id, detail: TOO_MANY_HELD });
        if (!dry) {
          hold = quarantineWrite(store, {
            op: "update", targetId: local.id, ifRev: local.rev, namespace: local.namespace, title, body, tags: [...withMarks(local), ...(outside ? [ORIGIN_DECLARED] : [])], sensitivity: stricter(local) ?? local.sensitivity ?? DEFAULT_SENSITIVITY, importedUnverified: true, claims: claim ?? undefined,
            findings: [{ category: "approval", label: editedHere ? "the note and its file were both edited: this is the file's version (approve to use it)" : "the note is pinned and its file changed: this is the file's version (approve to use it)", field: "body" }, ...flags],
          });
        }
        remember(rel, hold ? [local.id, hash, before[2], hold] : [local.id, hash, before[2]]);
        if (hold) held();
        return push("conflict", { id: local.id, detail: `${editedHere ? "the note was edited here too" : "the note is pinned"}, so it stays; the file's version ${dry ? "would be" : "is"} held for you (monomem review held)` });
      }
    }

    if (!local) {
      const waiting = queue ? store.pendingQuarantineId(namespace, title, body, outside ? [...tags, ORIGIN_DECLARED] : tags) : null;
      // The same text already waits: as this file from a run that was stopped, or as someone's own save. Another file's hold is that file's.
      if (waiting !== null && !heldFor.has(waiting)) {
        const whose = holdIsFrom(store, waiting, source);
        if (!dry && whose === "this file") {
          mergeHeldClaims(store, waiting, { ...claim, track: true });
          heldFor.add(waiting);
          remember(rel, [-waiting, hash, hash]);
        }
        // A held CHANGE of some other note does not stand for this file: it goes in on its own.
        if (whose !== "an edit") return push("quarantined", { detail: `already held (held write #${waiting})` });
      }
      const twin = twinOf(namespace, title, hash, source);
      if (twin) {
        // Not a note this file made: someone's own, or from elsewhere. A file with the same words does not get to say who wrote it.
        if (!twin.imported_unverified || twin.source !== source) return push("skipped", { id: twin.id, detail: "a note with this very text is already here" });
        note = twin;
        remember(rel, [twin.id, hash, hash]);
        if (twin.archived_at) return push("skipped", { id: twin.id, detail: `the same note is archived here; bring it back with: monomem restore ${twin.id}` });
        return await unchanged(twin, "the same note is already here");
      }
    }
    const action = local ? "updated" : "created";
    if (dry) {
      const bad = checkSizes({ title, body, tags }) ?? checkNames({ namespace, tags });
      if (bad) return push("rejected", { detail: bad });
      const why = [...new Set(lintContent({ title, body, tags }).map((f) => f.category))];
      return push(action, { id: local?.id, detail: why.length ? `the memory linter may hold or refuse it (${why.join(", ")})` : undefined });
    }
    if (heldNow >= MAX_HELD_PER_RUN && lintContent({ title, body, tags }).length) return push("rejected", { id: local?.id, detail: TOO_MANY_HELD });
    if (local && (opts.namespace || named) && namespace !== local.namespace) otherNamespace++;
    try {
      const updated = headerDate(fm, "updated") ?? byGit?.updated ?? read.mtime;
      const created = headerDate(fm, "created") ?? byGit?.created ?? updated;
      const n = local
        ? store.update(local.id, { title, body, tags: withMarks(local), ...(stricter(local) ? { sensitivity: stricter(local) } : {}), ...(outside ? { outside: true } : {}) }, { ifRev: local.rev, importedUnverified: true, alsoTouchedBy: claim?.names })
        : store.create(
            {
              namespace, title, body, tags, created_at: created,
              source,
              ...(label ? { sensitivity: label } : {}),
              ...(outside ? { outside: true } : {}),
            },
            { updatedAt: created > updated ? created : updated, importedUnverified: true, importedWrittenBy: claim?.writer, importedCreatedBy: claim?.creator, mergedFromWriters: claim?.names, skipEdges: notLinked }
          );
      if (!n) return push("skipped", { detail: "the note was deleted during the import" });
      if (local && claim) addWriterClaims(store, n.id, claim, { correct: true });
      await maybeEmbed(store, n);
      remember(rel, [n.id, hash, textHash(n)]);
      push(action, { id: n.id });
    } catch (e) {
      if (e instanceof QuarantinedError) {
        mergeHeldClaims(store, e.quarantineId, { ...claim, track: !local });
        if (!local) heldFor.add(e.quarantineId);
        remember(rel, local && before ? [local.id, hash, before[2], e.quarantineId] : [-e.quarantineId, hash, hash]);
        held();
        push("quarantined", { detail: e.message });
      } else if (e instanceof ValidationError) push("rejected", { detail: e.message });
      else throw e;
    }
  };

  try {
    for (const file of found.files) {
      try {
        await one(file);
      } catch (e) {
        // One note or held write that cannot be opened does not stop the others.
        if (!(e instanceof ValidationError || e instanceof NoteUnreadableError)) throw e;
        entries.push({ file: relOf(file), action: "rejected", detail: e.message });
      }
    }
  } finally {
    save(); // an interrupted run keeps what it already brought in
  }
  const counts: Record<FolderAction, number> = { created: 0, updated: 0, unchanged: 0, skipped: 0, conflict: 0, quarantined: 0, rejected: 0 };
  for (const e of entries) counts[e.action]++;
  return {
    dir, entries, counts, writers, noWriter, writersAdded, tagsLeftOut, otherNamespace, writersLeftOut, refsLeftOut, notRead: found.notRead,
    ...(notLinked && counts.created ? { notLinked: true as const } : {}),
    ...(opts.writerField && !fieldSeen && found.files.length ? { fieldNotFound: true as const } : {}),
    ...(git?.shallow ? { shallowHistory: true as const } : {}),
  };
}
