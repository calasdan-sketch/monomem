// `monomem import --dir <folder> --keep-files | --writer <name> | --writer-from folder|git | --writer-field <field>`: bring an
// existing folder of notes in, with who wrote each one, and never write to the folder.
//
// This is not the sync folder (sync.ts): that one writes a Monomem header into each file so both sides can keep merging. Here the
// files belong to the person and their other tools, so what the files became is remembered in the database instead: path -> note
// id, the file's text hash and the note's text hash after the import. Running it again brings in new files, updates a note whose
// file changed, and leaves alone a note that was edited, archived or deleted here.
//
// Where a writer comes from, first match wins: the file's own header, then --writer-from, then --writer. All of them are claims
// (sync/writers.ts). A file that names nobody comes in too, and the report counts it.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { QuarantinedError, ValidationError, type NoteRecord, type Store } from "../store.js";
import { normDir } from "../git-trail.js";
import { stripImportTrust } from "../import-trust.js";
import { lintContent } from "../lint.js";
import { isManagedTag } from "../reserved-tags.js";
import { maybeEmbed } from "../search-service.js";
import { quarantineWrite } from "../store/quarantine.js";
import { addWriterClaims, heldClaims, noteIdsByTitle, saveHeldClaims } from "../store/writer-claims.js";
import { contentHash } from "../sync-hash.js";
import { claimOf, headerClaim, type WriterClaim } from "../sync/writers.js";
import { fileContent, isOurFile, parseNoteFile } from "../sync.js";
import { ORIGIN_PREFIX } from "../taint.js";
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
  claimed_writer?: string;
}

export interface FolderResult {
  dir: string;
  entries: FolderEntry[];
  counts: Record<FolderAction, number>;
  /** Claimed writer -> how many notes came in, were updated, or are already here with that name. */
  writers: Record<string, number>;
  /** Files among those that name no writer. */
  no_writer: number;
  /** Notes that were already here and got a writer's name on this run. */
  writers_added: number;
  /** What the folder holds that was not read. */
  not_read: { other_text: number; links: number };
  /** `--writer-from git` in a shallow clone: the names come from part of the history. */
  shallow_history?: true;
}

/** What one file became: the note's id (minus the held write's id while it was only held), and both text hashes at that time. */
type Known = Record<string, [id: number, file: string, note: string]>;

const MAX_BYTES = 1024 * 1024;
const MAX_FILES = 100_000;
const SAVE_EVERY = 200;
const OTHER_TEXT = /\.(?:txt|markdown|mdx?c?|mdown|org|rst|adoc)$/i;
/** Text only: the namespace a file ends up in depends on the options of the run, not on the file. */
const textHash = (c: { title: string; body: string; tags: string[] }): string => contentHash({ namespace: "", title: c.title, body: c.body, tags: c.tags.filter((t) => !t.startsWith(ORIGIN_PREFIX)) });
const mapKey = (dir: string): string => `import_folder:${createHash("sha256").update(normDir(dir)).digest("hex").slice(0, 16)}`;

function readKnown(store: Store, key: string): Known {
  try {
    const v = JSON.parse(store.getMeta(key) ?? "{}") as Record<string, unknown>;
    return Object.assign(Object.create(null), Object.fromEntries(Object.entries(v).filter(([, e]) => Array.isArray(e) && typeof e[0] === "number" && typeof e[1] === "string" && typeof e[2] === "string"))) as Known;
  } catch {
    return Object.create(null) as Known; // damaged: files are matched by their text instead (twinOf)
  }
}

/** Every .md file below `root`, at any depth. Dot folders, node_modules and links are not entered. */
function walk(root: string): { files: string[]; otherText: number; links: number; unreadable: string[] } {
  const out = { files: [] as string[], otherText: 0, links: 0, unreadable: [] as string[] };
  const go = (dir: string): void => {
    let list: import("node:fs").Dirent[];
    try {
      list = readdirSync(dir, { withFileTypes: true });
    } catch {
      out.unreadable.push(dir);
      return;
    }
    for (const e of list) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) out.links++;
      else if (e.isDirectory()) go(p);
      else if (!e.isFile()) continue;
      else if (/\.md$/i.test(e.name)) out.files.push(p);
      else if (OTHER_TEXT.test(e.name)) out.otherText++;
      if (out.files.length > MAX_FILES) throw new ValidationError(`more than ${MAX_FILES} .md files in ${root}; point --dir at a smaller folder`);
    }
  };
  go(root);
  out.files.sort();
  return out;
}

/** A date the header gives, as ISO; undefined when there is none, it is not a date, or it lies in the future. */
function headerDate(fm: Record<string, unknown>, fields: string[]): string | undefined {
  for (const f of fields) {
    const t = typeof fm[f] === "string" ? Date.parse(fm[f] as string) : NaN;
    if (!Number.isNaN(t) && t > 0 && t <= Date.now()) return new Date(t).toISOString();
  }
  return undefined;
}

export async function importFolder(store: Store, dir: string, opts: FolderOptions = {}): Promise<FolderResult> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new ValidationError(`not a directory: ${dir}`);
  const dry = opts.dryRun === true;
  const root = realpathSync(dir);
  const fallback = opts.writer === undefined ? null : claimOf([opts.writer]);
  if (opts.writer !== undefined && !fallback) throw new ValidationError("--writer needs a name");
  const git = opts.writerFrom === "git" ? await gitWriters(root) : null;
  const found = walk(root);
  const key = mapKey(root);
  const known = readKnown(store, key);
  let unsaved = 0;
  const remember = (rel: string, id: number, file: string, note: string): void => {
    if (dry) return;
    known[rel] = [id, file, note];
    if (++unsaved >= SAVE_EVERY) save();
  };
  const save = (): void => {
    if (!unsaved) return;
    store.setMeta(key, JSON.stringify(known));
    unsaved = 0;
  };

  const entries: FolderEntry[] = found.unreadable.map((p) => ({ file: relative(root, p) || ".", action: "rejected" as const, detail: "this folder cannot be read" }));
  const writers: Record<string, number> = Object.create(null);
  let noWriter = 0;
  let writersAdded = 0;

  /** A note with this very text in this namespace, or in any (null). A moved file, a second copy, or an approved held note. Archived ones last. */
  const twinOf = (namespace: string | null, title: string, hash: string): NoteRecord | null => {
    for (const id of noteIdsByTitle(store, title, namespace)) {
      const n = store.read(id); // gate-ok: local operator import: compares text, returns nothing to a caller
      if (n && textHash(n) === hash) return n;
    }
    return null;
  };

  const one = async (file: string): Promise<void> => {
    const rel = gitPathKey(relative(root, file).split(sep).join("/"));
    let claim: WriterClaim | null = null;
    const push = (action: FolderAction, extra: { id?: number; detail?: string } = {}): void => {
      entries.push({ file: rel, action, ...extra, ...(claim ? { claimed_writer: claim.writer } : {}) });
      if (action === "skipped" || action === "rejected") return;
      if (claim) writers[claim.writer] = (writers[claim.writer] ?? 0) + 1;
      else noWriter++;
    };
    if (/\.sync-conflict-|\(conflicted copy/i.test(basename(file))) return push("skipped", { detail: "sync-tool conflict copy; merge it by hand" });
    let text: string;
    let mtime: string;
    try {
      const st = statSync(file);
      if (st.size > MAX_BYTES) return push("rejected", { detail: `larger than ${MAX_BYTES / 1024 / 1024} MiB; split it` });
      text = readFileSync(file, "utf8");
      mtime = new Date(Math.min(st.mtimeMs, Date.now())).toISOString();
    } catch (e) {
      return push("rejected", { detail: `unreadable: ${(e as Error).message}` });
    }
    const parsed = parseNoteFile(text);
    const { fm } = parsed;
    if (isOurFile(parsed)) return push("skipped", { detail: "written by `monomem export`; bring it in with plain `monomem import --dir`, which keeps the note's identity" });

    const folders = rel.split("/").slice(0, -1);
    const folderWriter = opts.writerFrom === "folder" ? claimOf([folders.shift() ?? ""]) : null;
    claim = headerClaim(fm, opts.writerField) ?? folderWriter ?? git?.files.get(rel) ?? fallback;
    const raw = fileContent(parsed, file, root);
    const named = typeof fm.namespace === "string" && fm.namespace.trim() !== "";
    const namespace = named ? raw.namespace : opts.namespace || folders[0] || "default";
    // Marks only a person or Monomem itself may set (reviewed, task, obs.*) do not come in from someone else's file.
    const tags = (stripImportTrust({ tags: raw.tags }).tags as string[]).filter((t) => !isManagedTag(t) && !t.startsWith(ORIGIN_PREFIX));
    const { title, body } = raw;
    const outside = opts.outside === true || raw.tags.some((t) => t.startsWith(ORIGIN_PREFIX));
    const hash = textHash({ title, body, tags });
    const addClaim = (n: NoteRecord): string | undefined => {
      if (!claim || n.pinned || !addWriterClaims(store, n.id, claim, dry)) return undefined;
      writersAdded++;
      return "writer's name added";
    };

    const before = known[rel];
    const local = before && before[0] > 0 ? store.read(before[0]) : null; // gate-ok: local operator import: compares text, returns nothing to a caller
    if (before && before[0] > 0 && before[1] === hash) {
      if (!local) return push("skipped", { detail: "you deleted this note here; the file has not changed since" });
      return push("unchanged", { id: local.id, detail: addClaim(local) });
    }
    if (local) {
      if (local.archived_at) return push("skipped", { id: local.id, detail: `the file changed, but its note is archived here; bring it back with: monomem restore ${local.id}` });
      const now = textHash(local);
      if (now === hash) {
        remember(rel, local.id, hash, now);
        return push("unchanged", { id: local.id, detail: addClaim(local) });
      }
      if (now !== before[2]) {
        // Edited on both sides: the note stays, and the file's text waits for a person. Nothing is overwritten unseen.
        if (!dry && store.pendingQuarantineId(local.namespace, title, body, tags) === null) {
          quarantineWrite(store, {
            op: "update", targetId: local.id, ifRev: local.rev, namespace: local.namespace, title, body, tags, importedUnverified: true, claims: { names: claim?.names },
            findings: [{ category: "approval", label: "the note and its file were both edited: this is the file's version (approve to use it)", field: "body" }],
          });
        }
        remember(rel, local.id, hash, now);
        return push("conflict", { id: local.id, detail: "the note was edited here too, so it stays; the file's version is held for you (monomem review held)" });
      }
    }

    const heldBefore = before && before[0] < 0 && before[1] === hash; // this same text was held on an earlier run
    const held = heldBefore && store.getQuarantine(-before[0]) ? -before[0] : store.pendingQuarantineId(local?.namespace ?? namespace, title, body, tags);
    if (held !== null) {
      if (claim && !dry && !heldClaims(store, held).writer) saveHeldClaims(store, held, { ...claim });
      return push("quarantined", { detail: `already held (held write #${held})` });
    }
    if (!local) {
      const twin = twinOf(heldBefore ? null : namespace, title, hash);
      if (twin) {
        remember(rel, twin.id, hash, textHash(twin));
        if (twin.archived_at) return push("skipped", { id: twin.id, detail: `the same note is archived here; bring it back with: monomem restore ${twin.id}` });
        return push("unchanged", { id: twin.id, detail: ["the same note is already here", addClaim(twin)].filter(Boolean).join("; ") });
      }
      if (heldBefore) return push("skipped", { detail: "it was held earlier and you did not approve it" });
    }
    const action = local ? "updated" : "created";
    if (dry) {
      const flags = [...new Set(lintContent({ title, body, tags }).map((f) => f.category))];
      return push(action, { ...(local ? { id: local.id } : {}), ...(flags.length ? { detail: `the memory linter may hold or refuse it (${flags.join(", ")})` } : {}) });
    }
    try {
      const created = headerDate(fm, ["created_at", "created", "date"]);
      const updated = headerDate(fm, ["updated_at", "updated", "modified"]) ?? mtime;
      const n = local
        ? store.update(local.id, { title, body, tags, ...(outside ? { outside: true } : {}) }, { ifRev: local.rev, importedUnverified: true, alsoTouchedBy: claim?.names })
        : store.create(
            { namespace, title, body, tags, source: typeof fm.source === "string" ? fm.source : undefined, created_at: created ?? updated, ...(fm.sensitivity !== undefined ? { sensitivity: String(fm.sensitivity) } : {}), ...(outside ? { outside: true } : {}) },
            { updatedAt: created && created > updated ? created : updated, importedUnverified: true, importedWrittenBy: claim?.writer, importedCreatedBy: claim?.creator, mergedFromWriters: claim?.names }
          );
      if (!n) return push("skipped", { detail: "the note was deleted during the import" });
      await maybeEmbed(store, n);
      remember(rel, n.id, hash, textHash(n));
      push(action, { id: n.id });
    } catch (e) {
      if (e instanceof QuarantinedError) {
        remember(rel, local?.id ?? -e.quarantineId, hash, before?.[2] ?? ""); // decided by a person: the same text is not queued again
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
  return { dir, entries, counts, writers, no_writer: noWriter, writers_added: writersAdded, not_read: { other_text: found.otherText, links: found.links }, ...(git?.shallow ? { shallow_history: true as const } : {}) };
}
