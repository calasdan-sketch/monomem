// `monomem backup --plain on|off|now|status`: the daily copy of the notes as plain Markdown files (plain-copy.ts).
import { Store } from "../store.js";
import { DATA_DIR, DB_PATH } from "../config.js";
import { parseFlags, str } from "./shared.js";
import { parseSensitivity, sensitivityRank, SENSITIVITY_HELP } from "../sensitivity.js";
import { requireOperator } from "../operator-gate.js";
import { updateUiSettings, readUiSettings, readPlainCopyStatus } from "../ui/settings.js";
import { deletePlainCopy, leftOutText, notesSealed, plainCopyCeiling, plainCopyDir, plainFileCount, plainFilesLeft, runPlainCopy } from "../plain-copy.js";
import { plainCopyOn } from "../prompt/switches.js";
import { dirname } from "node:path";

const USAGE = "Usage: monomem backup --plain on [--max-sensitivity public|internal|private] | --plain off [--delete] | --plain now | --plain status";
const plural = (n: number): string => `${n} note${n === 1 ? "" : "s"}`;

export async function plainCopyMain(args: string[]): Promise<void> {
  const { flags, rest } = parseFlags(args, { values: ["plain", "max-sensitivity"], bools: ["delete"] });
  process.exitCode = await plainCopyCmd(str(flags.plain) ?? "", str(flags["max-sensitivity"]), flags.delete === true, rest.length > 0);
}

/** `encrypt enable`: a yes to plain files given for an earlier key does not count for a new one, and files already there are named. */
export function afterEncryptEnable(newKey: boolean): void {
  if (newKey && readUiSettings(DATA_DIR).plain_copy_encrypted) updateUiSettings({ plain_copy_encrypted: false }, DATA_DIR);
  const left = plainFilesLeft(DB_PATH);
  if (left) console.log(`WARNING: the daily readable copy is NOT encrypted. ${left}.`);
}

async function plainCopyCmd(action: string, maxSensitivity: string | undefined, del: boolean, extra: boolean): Promise<number> {
  const dbPath = DB_PATH;
  const dataDir = DATA_DIR;
  const dir = plainCopyDir(dbPath);
  const forced = (process.env.MONOMEM_PLAIN_COPY ?? "").trim();
  if (!["on", "off", "now", "status"].includes(action) || extra || (maxSensitivity !== undefined && action !== "on") || (del && action !== "off")) {
    console.error(USAGE);
    return 1;
  }
  if (action === "status") {
    const on = plainCopyOn(process.env, dataDir);
    const s = readPlainCopyStatus(dirname(dbPath));
    console.log(`Daily readable copy: ${on ? "on" : "off"}${forced ? " (set by MONOMEM_PLAIN_COPY)" : ""}`);
    const files = plainFileCount(dbPath);
    console.log(`Folder: ${dir} (${files.copies} files${files.kept ? `, ${files.kept} set aside in .kept` : ""})`);
    if (on) {
      try {
        console.log(`Notes labelled above "${plainCopyCeiling(process.env, dataDir)}" stay out.`);
      } catch (e) {
        console.log((e as Error).message);
      }
    }
    if (s) console.log(s.ok ? `Last copy: ${s.at}, ${plural(s.notes ?? 0)}${leftOutText(s.left_out) ? `; left out: ${leftOutText(s.left_out)}` : ""}` : `Last try (${s.at}) ${s.problems ? "is not complete" : "failed"}: ${s.error}${s.last_ok ? `\nLast complete copy: ${s.last_ok}` : ""}`);
    if (!on) console.log("Turn it on: monomem backup --plain on");
    return 0;
  }
  if (action === "off") {
    updateUiSettings({ plain_copy: "off" }, dataDir);
    console.log(forced && plainCopyOn(process.env, dataDir) ? "The saved switch is off, but MONOMEM_PLAIN_COPY=on still turns the daily readable copy on: remove that setting too." : "The daily readable copy is off.");
    if (del) {
      const r = deletePlainCopy(dbPath);
      if (!r) {
        console.error("A copy is being made right now, so nothing was deleted. Run the same command again in a few minutes.");
        return 1;
      }
      console.log(`Deleted ${r.removed} plain file${r.removed === 1 ? "" : "s"} from ${dir}.${r.left ? ` ${r.left} file${r.left === 1 ? " " : "s"} of yours, changed by you or set aside in .kept ${r.left === 1 ? "is" : "are"} still there, readable.` : ""}`);
    } else if (plainFilesLeft(dbPath)) {
      console.log(`Still readable: ${plainFilesLeft(dbPath)}.`);
    }
    return 0;
  }

  const max = maxSensitivity === undefined ? undefined : parseSensitivity(maxSensitivity);
  if (max === null) {
    console.error(`--max-sensitivity must be ${SENSITIVITY_HELP} (got ${JSON.stringify(maxSensitivity)}); nothing changed`);
    return 1;
  }
  if (forced && !plainCopyOn(process.env, dataDir)) {
    console.error(`MONOMEM_PLAIN_COPY=${forced} keeps the daily readable copy off here: remove that setting first. Nothing changed.`);
    return 1;
  }
  const store = new Store(dbPath);
  try {
    if (action === "on") {
      const saved = readUiSettings(dataDir);
      const sealed = notesSealed(store, dbPath);
      if (sealed && !saved.plain_copy_encrypted) {
        console.log(`Your notes are encrypted. This would write them as readable, unencrypted files into ${dir}.`);
        await requireOperator(`Keeping a daily readable copy of encrypted notes${(max ?? saved.plain_copy_max) === "private" ? ", private ones included," : ""}`);
      } else if (max && sensitivityRank(max) > sensitivityRank(saved.plain_copy_max)) {
        await requireOperator(`Putting notes labelled "${max}" into readable files`);
      }
      updateUiSettings({ plain_copy: "on", plain_copy_encrypted: sealed, ...(max ? { plain_copy_max: max } : {}) }, dataDir);
    }
    if (!plainCopyOn(process.env, dataDir)) {
      console.error("The daily readable copy is off. Turn it on: monomem backup --plain on");
      return 1;
    }
    const r = await runPlainCopy(store, dbPath, { dataDir, force: true, by: "cli" });
    if (r.reason === "busy") {
      console.log(`Another Monomem process is making the copy right now, so nothing was refreshed. Look in ${dir} in a moment, or run this again in a few minutes.`);
      return 1;
    }
    if (!r.made) {
      console.error(`The readable copy was not made: ${r.error}`);
      return 1;
    }
    console.log(`${plural(r.notes ?? 0)} as plain text files (Markdown) in ${r.dir} (${r.written} written, ${r.removed} removed).`);
    const left = leftOutText(r.left_out);
    if (left) console.log(`Left out: ${left}.${r.left_out?.above_label ? " To include private notes: monomem backup --plain on --max-sensitivity private" : ""}`);
    if (r.moved) console.log(`${r.moved} file(s) you had changed, or of notes this database does not know, were moved to the .kept folder there.`);
    if (r.error) console.error(r.error);
    if (action === "on") console.log("Refreshed once a day while Monomem or a connected app runs. These files are not encrypted: anyone who can open the folder can read them.\nTurn it off: monomem backup --plain off --delete");
    return r.error ? 1 : 0;
  } finally {
    store.close();
  }
}
