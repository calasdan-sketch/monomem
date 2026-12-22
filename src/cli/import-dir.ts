// `monomem import --dir <folder>`. Plain: merge a sync folder back (sync.ts; files get a Monomem header). With --keep-files or a
// --writer option: bring in a folder that belongs to you and your other tools, without writing to it (importers/folder.ts).
import { existsSync } from "node:fs";
import { errorLine, str } from "./shared.js";

type Flags = Record<string, string | true>;
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const REJECTED = (n: number): string =>
  `\n!!! ${n} FILE(S) WERE REJECTED AND NOT IMPORTED (see the "rejected" lines above). ` +
  `Nothing was dropped silently; fix those files and import again. Exit status 1.`;
const HOW_TO_NAME = "--writer <name>, or --writer-from folder|git";

export async function importDirCmd(dbPath: string, flags: Flags): Promise<void> {
  const dir = str(flags.dir);
  const folderFlags = ["keep-files", "writer", "writer-from", "writer-field", "outside"].filter((f) => flags[f] !== undefined);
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
  const r = await importMarkdown(store, dir, { dryRun: flags["dry-run"] === true, allowMove: flags["allow-move"] === true, namespace: str(flags.namespace) });
  if (r.counts.rejected > 0) process.exitCode = 1;
  if (flags.json) return void console.log(JSON.stringify(r, null, 2));
  for (const e of r.entries) {
    if (e.action === "unchanged") continue;
    console.log(`${e.action.padEnd(11)} ${e.file}${e.id ? ` (#${e.id})` : ""}${e.detail ? ` — ${e.detail}` : ""}`);
  }
  const c = r.counts;
  console.log(
    `${flags["dry-run"] ? "[dry run] " : ""}Imported from ${r.dir}: ${c.created} created, ${c.updated} updated, ` +
      `${c.restored} restored, ${c.unchanged} unchanged, ${c.skipped} skipped, ${c.conflict} conflict(s), ` +
      `${c.quarantined} held, ${c.rejected} rejected.`
  );
  if (r.noWriter > 0) {
    console.log(
      flags["dry-run"]
        ? `${plural(r.noWriter, "file names", "files name")} no writer, so Monomem would not know who wrote ${r.noWriter === 1 ? "it" : "them"}. To say who: add ${HOW_TO_NAME} (this also leaves your files as they are).`
        : `${plural(r.noWriter, "file names", "files name")} no writer: Monomem only knows that you imported ${r.noWriter === 1 ? "it" : "them"}.`
    );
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
    const more = [e.claimed_writer !== undefined ? `writer: ${printable(e.claimed_writer, 80)}` : "", e.detail ? printable(e.detail, 300) : ""].filter(Boolean).join("; ");
    console.log(`${e.action.padEnd(11)} ${printable(e.file, 300)}${e.id ? ` (#${e.id})` : ""}${more ? ` — ${more}` : ""}`);
  }
  const c = r.counts;
  console.log(
    `${dry ? "[dry run] " : ""}Read ${printable(r.dir, 300)}: ${c.created} created, ${c.updated} updated, ${c.unchanged} unchanged, ${c.skipped} skipped, ` +
      `${c.conflict} edited on both sides, ${c.quarantined} held, ${c.rejected} rejected.`
  );
  const names = Object.entries(r.writers).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  if (names.length) {
    console.log(`Writers: ${names.slice(0, 20).map(([w, n]) => `${printable(w, 80)} (${n})`).join(", ")}${names.length > 20 ? `, and ${names.length - 20} more` : ""}.`);
    console.log("These names are claims: they come from your files, and Monomem cannot check them. Each note is stamped as imported by you.");
  }
  if (r.no_writer > 0) console.log(`${plural(r.no_writer, "file names", "files name")} no writer. To say who wrote ${r.no_writer === 1 ? "it" : "them"}: ${HOW_TO_NAME}. You can run the import again with one of these; nothing comes in twice.`);
  if (r.writers_added > 0) console.log(`${plural(r.writers_added, "note")} already here ${dry ? "would get" : "got"} a writer's name.`);
  if (r.shallow_history) console.log("This git clone has only part of its history (a shallow clone), so older files may carry the wrong name. `git fetch --unshallow` gets the rest.");
  if (r.not_read.other_text > 0) console.log(`${plural(r.not_read.other_text, "text file")} not read: only .md files are.`);
  if (r.not_read.links > 0) console.log(`${plural(r.not_read.links, "link")} not followed.`);
  if (c.quarantined + c.conflict > 0 && !dry) console.log("Held text waits for you: monomem review held");
  console.log(dry ? "Dry run: nothing was written." : "Your files were not changed.");
  if (c.rejected > 0) console.error(REJECTED(c.rejected));
}
