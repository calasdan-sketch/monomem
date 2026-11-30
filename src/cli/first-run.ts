// Light on purpose (cli.ts imports it statically): no imports that reach config.js.
import { existsSync } from "node:fs";

/** Words people type first that are not commands; each names the real command. Merged into VERB_HINTS in cli.ts. */
export const GUESSED_WORD_HINTS: Record<string, string> = {
  remember: "There is no 'remember' command. To save a note: monomem add \"text\"",
  save: "There is no 'save' command. To save a note: monomem add \"text\"",
  note: "There is no 'note' command. To save a note: monomem add \"text\"   (read one: monomem show <id>)",
  find: "There is no 'find' command. To search your notes: monomem search \"words\"",
  query: "There is no 'query' command. To search your notes: monomem search \"words\"",
  remove: "There is no 'remove' command. To hide a note: monomem archive <id>   (to forget it: monomem forget <id>)",
  list: "There is no 'list' command. To list your notes: monomem ls",
  status: "There is no 'status' command. To check that everything works: monomem check",
};

/** The two lines `monomem` starts with before any data exists (a first-time visitor), else "". Creates nothing. */
export function firstRunLines(dbPath: string): string {
  return existsSync(dbPath) ? "" : "New here?  monomem demo --open   shows what it does in 60 seconds.\n           monomem setup       connects your agents (shows the change, asks first).\n";
}
