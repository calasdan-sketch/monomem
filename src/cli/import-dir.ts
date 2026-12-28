// `monomem import --dir <folder>`. Plain: merge a sync folder back (sync.ts; files get a Monomem header). With --keep-files or a
// --writer option: bring in a folder that belongs to you and your other tools, without writing to it (importers/folder.ts).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { errorLine, str } from "./shared.js";
import { HEADER_LINE } from "../sync/writers.js";

const FOLDER_FLAGS = ["keep-files", "writer", "writer-from", "writer-field", "outside"] as const;
/** The options of a folder import, given with another kind of import: refused, never ignored. */
export const strayFolderFlag = (flags: Flags): string | undefined => FOLDER_FLAGS.find((f) => flags[f] !== undefined);

type Flags = Record<string, string | true>;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const REJECTED = (n: number): string =>
  `\n!!! ${n} FILE(S) WERE REJECTED AND NOT IMPORTED (see the "rejected" lines above). ` +
  `Nothing was dropped silently; fix those files and import again. Exit status 1.`;
const HOW_TO_NAME = "--writer <name>, or --writer-from folder|git";

export async function importDirCmd(dbPath: string, flags: Flags): Promise<void> {
  const dir = str(flags.dir);
  const folderFlags = FOLDER_FLAGS.filter((f) => flags[f] !== undefined);
  if (!dir) {
    if (folderFlags.length) console.error(errorLine(`--${folderFlags[0]} goes with --dir <folder>`));
    console.error("Usage: monomem import --dir <path> [--dry-run] [--namespace ns] [--allow-move] [--json]");
    console.error("       monomem import --dir <path> --keep-files [--writer <name>] [--writer-from folder|git] [--writer-field <field>] [--outside] [--namespace ns] [--dry-run] [--json]");
    console.error("       monomem import --file backup.json [--no-dedupe] [--json] [--require-attestation]");
    process.exit(1);
  }
  const { Store, SCHEMA_VERSION, ValidationError } = await import("../store.js");
  const { printable } = await import("../security.js");
  let store: InstanceType<typeof Store> | null = null;
  let unlock = (): void => undefined;
  try {
    if (folderFlags.length) {
      if (flags["allow-move"] === true) throw new ValidationError("--allow-move is for a sync folder; it does not go with --keep-files or the --writer options");
      const { WRITER_SOURCES } = await import("../importers/folder.js");
      const from = str(flags["writer-from"]);
      if (from !== undefined && !(WRITER_SOURCES as readonly string[]).includes(from)) throw new ValidationError(`--writer-from takes ${WRITER_SOURCES.join(" or ")} (got ${JSON.stringify(from.slice(0, 60))})`);
      const field = flags["writer-field"];
      if (field !== undefined && !HEADER_LINE.test(`${str(field)?.trim() ?? ""}:`)) throw new ValidationError("--writer-field needs the name of a header field, such as builder");
      // A dry run writes nothing: with no memory yet it makes no database, and it does not upgrade the one of an older version.
      const dry = flags["dry-run"] === true;
      const older = dry && existsSync(dbPath) && Store.peekSchemaVersion(dbPath) !== SCHEMA_VERSION;
      if (older) console.error("Your memory was last used by another version of Monomem, so this dry run does not open it: every file is shown as new.");
      if (!dry) unlock = await oneAtATime(dbPath);
      store = new Store(older || (dry && !existsSync(dbPath)) ? ":memory:" : dbPath);
      await folder(store, dir, flags);
    } else {
      store = new Store(dbPath);
      await vault(store, dir, flags);
    }
  } catch (e) {
    if (!(e instanceof ValidationError)) throw e;
    console.error(errorLine(printable(e.message, 600)));
    process.exitCode = 1;
  } finally {
    store?.close();
    unlock();
  }
}

/** Is the process that wrote this lock still there? */
function running(lock: string): boolean {
  try {
    const pid = Number(readFileSync(lock, "utf8"));
    if (!(pid > 0)) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM"; // someone else's process
  }
}

/** Two folder imports at the same time would each bring in the same new files. */
async function oneAtATime(dbPath: string): Promise<() => void> {
  const { ValidationError } = await import("../store.js");
  const lock = join(dirname(dbPath), "import-folder.lock");
  mkdirSync(dirname(lock), { recursive: true });
  for (let again = true; ; again = false) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      return () => rmSync(lock, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (!again || running(lock)) throw new ValidationError(`another folder import is running; try again when it is done (if none is, delete ${lock})`);
      rmSync(lock, { force: true }); // left behind by an import that was stopped
    }
  }
}

async function vault(store: import("../store.js").Store, dir: string, flags: Flags): Promise<void> {
  const { countDeeper, importMarkdown } = await import("../sync.js");
  const { printable } = await import("../security.js");
  const r = await importMarkdown(store, dir, { dryRun: flags["dry-run"] === true, allowMove: flags["allow-move"] === true, namespace: str(flags.namespace) });
  if (r.counts.rejected > 0) process.exitCode = 1;
  const deeper = countDeeper(dir);
  if (flags.json) return void console.log(JSON.stringify({ ...r, deeper, ...(flags["dry-run"] === true ? { dryRun: true } : {}) }, null, 2));
  for (const e of r.entries) {
    if (e.action === "unchanged") continue;
    console.log(`${e.action.padEnd(11)} ${printable(e.file, 300)}${e.id ? ` (#${e.id})` : ""}${e.detail ? ` — ${printable(e.detail, 400)}` : ""}`);
  }
  const c = r.counts;
  console.log(
    `${flags["dry-run"] ? "[dry run] " : ""}Imported from ${printable(r.dir, 300)}: ${c.created} created, ${c.updated} updated, ` +
      `${c.restored} restored, ${c.unchanged} unchanged, ${c.skipped} skipped, ${c.conflict} conflict(s), ` +
      `${c.quarantined} held, ${c.rejected} rejected.`
  );
  if (r.noWriter > 0) {
    console.log(
      flags["dry-run"]
        ? `${plural(r.noWriter, "file does", "files do")} not say who wrote ${r.noWriter === 1 ? "it" : "them"}. To say who: add ${HOW_TO_NAME} (this also leaves your files as they are).`
        : `${plural(r.noWriter, "file does", "files do")} not say who wrote ${r.noWriter === 1 ? "it" : "them"}: Monomem only knows that you imported ${r.noWriter === 1 ? "it" : "them"}.`
    );
  }
  if (r.headerAdded > 0) {
    console.log(`${plural(r.headerAdded, "file")} ${flags["dry-run"] ? "would get" : "got"} a Monomem header, so later edits on both sides can be merged. To bring notes in and leave the files as they are, use --keep-files.`);
  }
  if (deeper > 0) console.log(`${plural(deeper, ".md file")} in deeper folders ${deeper === 1 ? "was" : "were"} not read: this command reads the folder and one level below it. --keep-files reads every level.`);
  if (r.foreignHeld > 0) console.log(`${r.foreignHeld} note(s) from other machines held for review (monomem review held list).`);
  const { refsLeftOutLine } = await import("../store/file-refs.js");
  const refsLine = refsLeftOutLine(r.refsLeftOut, printable);
  if (refsLine) console.log(refsLine);
  if (r.disputes > 0) console.log(`${r.disputes} note(s) had two different edits: the newer text is live and the other one is held for you to pick (monomem review).`);
  const { archiveLines } = await import("../sync-git.js");
  for (const l of archiveLines(r.archive)) console.log(l);
  if (c.rejected > 0) console.error(REJECTED(c.rejected));
}

async function folder(store: import("../store.js").Store, dir: string, flags: Flags): Promise<void> {
  const { importFolder } = await import("../importers/folder.js");
  const { printable } = await import("../security.js");
  const dry = flags["dry-run"] === true;
  const r = await importFolder(store, dir, {
    dryRun: dry,
    writer: str(flags.writer),
    writerFrom: str(flags["writer-from"]) as import("../importers/folder.js").WriterSource | undefined,
    writerField: str(flags["writer-field"]),
    namespace: str(flags.namespace),
    outside: flags.outside === true,
  });
  if (r.counts.rejected > 0) process.exitCode = 1;
  if (flags.json) return void console.log(JSON.stringify({ ...r, ...(dry ? { dryRun: true } : {}) }, null, 2));
  for (const e of r.entries) {
    if (e.action === "unchanged" && !e.detail) continue;
    // File names, folder names and writer names are other people's text: printed without control characters.
    const more = [e.claimedWriter !== undefined ? `writer: ${printable(e.claimedWriter, 80)}` : "", e.detail ? printable(e.detail, 300) : ""].filter(Boolean).join("; ");
    const label = e.action === "quarantined" ? "held" : e.action === "conflict" ? "note kept" : e.action;
    console.log(`${label.padEnd(11)} ${printable(e.file, 300)}${e.id ? ` (#${e.id})` : ""}${more ? ` — ${more}` : ""}`);
  }
  const c = r.counts;
  console.log(
    `${dry ? "[dry run] " : ""}Read ${printable(r.dir, 300)}: ${c.created} created, ${c.updated} updated, ${c.unchanged} unchanged, ${c.skipped} skipped, ` +
      `${c.conflict} edited on both sides or pinned, ${c.quarantined} held, ${c.rejected} rejected.`
  );
  const names = Object.entries(r.writers).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (names.length) {
    console.log(`Writers: ${names.slice(0, 20).map(([w, n]) => `${printable(w, 80)} (${n})`).join(", ")}${names.length > 20 ? `, and ${names.length - 20} more` : ""}.`);
    console.log("These names are claims: they come from your files, their git history or your --writer option, and Monomem cannot check them. Each note is stamped as imported by you.");
  }
  if (r.fieldNotFound) console.log(`No file has a "${printable(str(flags["writer-field"]) ?? "", 80)}" line in its header (the lines between the two --- at the top).`);
  const hint = `--writer <name>${flags["writer-from"] === undefined ? ", or --writer-from folder|git" : ""}`;
  if (r.noWriter > 0) console.log(`${plural(r.noWriter, "file does", "files do")} not say who wrote ${r.noWriter === 1 ? "it" : "them"}. To say who: ${hint}${flags["writer-field"] === undefined ? ", or --writer-field <field> when the header names the writer under a word of its own" : ""}. You can run the import again with one of these; nothing comes in twice.`);
  if (r.otherNamespace > 0) console.log(`${plural(r.otherNamespace, "note")} already here ${r.otherNamespace === 1 ? "stays in its" : "stay in their"} namespace: an import does not move notes.`);
  if (r.writersLeftOut > 0) console.log(`${plural(r.writersLeftOut, "file")} had more writers than a note keeps; the oldest were left out (never one on your distrust list).`);
  if (r.writersAdded > 0) console.log(`${plural(r.writersAdded, "note")} already here ${dry ? "would get" : "got"} a writer's name or a corrected one.`);
  if (r.tagsLeftOut > 0) console.log(`${plural(r.tagsLeftOut, "tag")} left out: "reviewed", "task" and the like are marks that only you or Monomem set.`);
  const { refsLeftOutLine } = await import("../store/file-refs.js");
  const refsLine = refsLeftOutLine(r.refsLeftOut, printable);
  if (refsLine) console.log(refsLine);
  if (r.shallowHistory) console.log("This git clone has only part of its history (a shallow clone), so older files may carry the wrong name. `git fetch --unshallow` gets the rest.");
  const no = r.notRead;
  if (no.files > 0) console.log(`${plural(no.files, "other file")} not read: only .md files are.`);
  if (no.folders > 0) console.log(`${plural(no.folders, "folder")} not read: names that start with a dot, and node_modules.`);
  if (no.links > 0) console.log(`${plural(no.links, "link")} not followed.`);
  if (r.notLinked && !dry) console.log("Similar notes are not linked yet, because there were so many. When you have time: monomem tidy edges");
  if (c.quarantined + c.conflict > 0 && !dry) console.log("Held text waits for you: monomem review held");
  console.log(dry ? "Dry run: nothing was written." : "Your files were not changed.");
  if (c.rejected > 0) console.error(REJECTED(c.rejected));
}
