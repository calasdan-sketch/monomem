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
  return existsSync(dbPath) ? "" : "New here? Run  monomem setup  to connect your AI apps, or  monomem demo --open  for a 60-second tour.\n";
}

/** Old Node, said in plain words before anything loads node:sqlite (which would crash with a stack trace). */
export function oldNodeText(min: string, have: string): string {
  return (
    `Monomem needs Node.js ${min} or newer, and this computer has Node ${have}.\n` +
    "  Fix: install Node 22.16+ or 24 LTS (https://nodejs.org), open a NEW terminal, check with:  node -v\n" +
    "  Just want to set it up now? This runs setup with a temporary Node 24 (nothing to install):\n" +
    "      npx -y -p node@24 -p monomem monomem setup\n" +
    "  Your apps will still start Monomem with the Node on this computer, so upgrade Node before relying on it.\n" +
    "  Nothing was changed. (Can't upgrade Node? Docker works too: see INSTALL.md.)"
  );
}
