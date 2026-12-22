// `monomem import --dir <folder>`. Plain: merge a sync folder back (sync.ts; files get a Monomem header). With --keep-files or a
// --writer option: bring in a folder that belongs to you and your other tools, without writing to it (importers/folder.ts).
import { existsSync } from "node:fs";
import { errorLine, str } from "./shared.js";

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
    console.error("Usage: monomem import --dir <path> [--dry-run] [--namespace ns] [--allow-move]");
    console.error("       monomem import --dir <path> --keep-files [--writer <name>] [--writer-from folder|git] [--writer-field <field>] [--outside] [--namespace ns] [--dry-run]");
    console.error("       monomem import --file backup.json [--no-dedupe] [--json] [--require-attestation]");
    process.exit(1);
  }
  const { Store, ValidationError } = await import("../store.js");
  let store: InstanceType<typeof Store> | null = null;
  try {
    if (folderFlags.length) {
      if (flags["allow-move"] === true) throw new ValidationError("--allow-move is for a sync folder; it does not go with --keep-files or the --writer options");
      const { WRITER_SOURCES } = await import("../importers/folder.js");
      const from = str(flags["writer-from"]);
      if (from !== undefined && !(WRITER_SOURCES as readonly string[]).includes(from)) throw new ValidationError(`--writer-from takes ${WRITER_SOURCES.join(" or ")} (got ${JSON.stringify(from.slice(0, 60))})`);
      // A dry run on a computer with no memory yet creates nothing, not even the database.
      store = new Store(flags["dry-run"] === true && !existsSync(dbPath) ? ":memory:" : dbPath);
      await folder(store, dir, flags);
    } else {
      store = new Store(dbPath);
      await vault(store, dir, flags);
    }
  } catch (e) {
    if (!(e instanceof ValidationError)) throw e;
    console.error(errorLine(e.message));
    process.exitCode = 1;
  } finally {
    store?.close();
  }
}

async function vault(store: import("../store.js").Store, dir: string, flags: Flags): Promise<void> {
  const { importMarkdown } = await import("../sync.js");
  const { printable } = await import("../security.js");
  const r = await importMarkdown(store, dir, { dryRun: flags["dry-run"] === true, allowMove: flags["allow-move"] === true, namespace: str(flags.namespace) });
  if (r.counts.rejected > 0) process.exitCode = 1;
  if (flags.json) return void console.log(JSON.stringify(r, null, 2));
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
  if (r.deeper > 0) console.log(`${plural(r.deeper, ".md file")} in deeper folders ${r.deeper === 1 ? "was" : "were"} not read: this command reads the folder and one level below it. --keep-files reads every level.`);
  if (r.foreignHeld > 0) console.log(`${r.foreignHeld} note(s) from other machines held for review (monomem review held list).`);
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
  if (flags.json) return void console.log(JSON.stringify({ ...r, ...(dry ? { dry_run: true } : {}) }, null, 2));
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
    console.log("These names are claims: they come from your files, and Monomem cannot check them. Each note is stamped as imported by you.");
  }
  if (r.fieldNotFound) console.log(`No file has a "${printable(str(flags["writer-field"]) ?? "", 80)}" line in its header (the lines between the two --- at the top).`);
  if (r.noWriter > 0) console.log(`${plural(r.noWriter, "file does", "files do")} not say who wrote ${r.noWriter === 1 ? "it" : "them"}. To say who: ${HOW_TO_NAME}${flags["writer-field"] === undefined ? ", or --writer-field <field> when the header names the writer under a word of its own" : ""}. You can run the import again with one of these; nothing comes in twice.`);
  if (r.writersAdded > 0) console.log(`${plural(r.writersAdded, "note")} already here ${dry ? "would get" : "got"} a writer's name or a corrected one.`);
  if (r.tagsLeftOut > 0) console.log(`${plural(r.tagsLeftOut, "tag")} left out: "reviewed", "task" and the like are marks that only you or Monomem set.`);
  if (r.shallowHistory) console.log("This git clone has only part of its history (a shallow clone), so older files may carry the wrong name. `git fetch --unshallow` gets the rest.");
  const no = r.notRead;
  if (no.files > 0) console.log(`${plural(no.files, "other file")} not read: only .md files are.`);
  if (no.folders > 0) console.log(`${plural(no.folders, "folder")} not read: names that start with a dot, and node_modules.`);
  if (no.links > 0) console.log(`${plural(no.links, "link")} not followed.`);
  if (c.quarantined + c.conflict > 0 && !dry) console.log("Held text waits for you: monomem review held");
  console.log(dry ? "Dry run: nothing was written." : "Your files were not changed.");
  if (c.rejected > 0) console.error(REJECTED(c.rejected));
}
