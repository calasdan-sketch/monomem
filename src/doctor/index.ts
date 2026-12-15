// `monomem doctor`: a list of small checks, run in order, then a verdict. Each area has its own file; a new check is a
// function in its own file added to CHECKS below. Moved out of cli.ts (it was one 580-line function) without changing
// what it prints.

import { newDoctor, type Doctor } from "./report.js";
import { nodeCheck, dataDirCheck } from "./runtime.js";
import { databaseCheck } from "./database.js";
import { securityCheck, keyFilesCheck, attestKeyCheck } from "./keys.js";
import { preUpgradeCopiesCheck } from "./backups.js";
import { distrustCheck, tokenCheck, tokensFileCheck, appKeysCheck } from "./tokens.js";
import { namespaceCheck } from "./namespaces.js";
import { recallHookCheck, claudeHookCheck, appEntriesCheck } from "./hooks.js";
import { captureCheck } from "./capture.js";
import { actionGuardCheck } from "./action-guard.js";
import { serverCheck } from "./server.js";
import { toolPinCheck } from "./tools.js";
import { rescanCheck } from "./rescan.js";
import { integrityCheck } from "./integrity.js";

/** The checks, in the order their lines are printed. Later checks read facts earlier ones put on `d`. */
export const CHECKS: ReadonlyArray<(d: Doctor) => Promise<void>> = [
  nodeCheck,
  dataDirCheck,
  databaseCheck,
  securityCheck,
  keyFilesCheck,
  preUpgradeCopiesCheck,
  attestKeyCheck,
  integrityCheck,
  distrustCheck,
  tokenCheck,
  tokensFileCheck,
  appKeysCheck,
  namespaceCheck,
  recallHookCheck,
  claudeHookCheck,
  appEntriesCheck,
  captureCheck,
  actionGuardCheck,
  serverCheck,
  toolPinCheck,
  rescanCheck,
];

/**
 * No data folder, no database and no 1.0.x data to move in: say "not set up yet" and the next step (exit 1) instead of
 * creating a fresh store. `header`: the command as typed (monomem doctor, or monomem check --setup).
 */
export async function notSetUp(header = "monomem doctor"): Promise<boolean> {
  const { DATA_DIR, DB_PATH, LEGACY_DATA_DIR } = await import("../config.js");
  const { existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  if (existsSync(DATA_DIR) || existsSync(DB_PATH) || existsSync(join(LEGACY_DATA_DIR, "state.db"))) return false;
  console.log(`${header}\n`);
  console.log(`Monomem is not set up yet (no data folder at ${DATA_DIR}). Next step: monomem setup   (connects your AI apps; shows each change and asks first)`);
  console.log("(Nothing was created.)");
  process.exitCode = 1;
  return true;
}

/** `cliPath`: the path of cli.js (app entries and hooks are checked against it). `header`: the command as typed. */
export async function doctor(cliPath: string, header = "monomem doctor"): Promise<void> {
  if (process.argv.includes("--fix") || process.argv.includes("--undo-fix")) return void (process.exitCode = await (await import("./fix.js")).fixMain(process.argv.slice(3)));
  const { BIND_HOST, API_PORT, MCP_HTTP_PORT, resolveToken, takeNewKeyNotice, TOKEN_FILE } = await import("../config.js");
  const { existsSync } = await import("node:fs");
  await import("node:path");
  await import("../store.js");
  const d = newDoctor(cliPath);
  // The first run of anything that needs the key creates it; doctor reports that in its own line below.
  if (!existsSync(TOKEN_FILE)) process.env.MONOMEM_NO_KEY_CREATE = "1";
  // Checking must not change anything: on a folder with no key yet, doctor does not make one (setup or start does).
  try {
    if (existsSync(TOKEN_FILE) || process.env.MONOMEM_TOKEN?.trim()) resolveToken();
  } catch {
    /* reported below */
  }
  d.keyJustCreated = takeNewKeyNotice();
  console.log(`${header}\n`);

  // Quiet for a person at a terminal: only the [warn] and [FAIL] lines (with their Fix lines). --verbose, or output that
  // goes to a file, a pipe or a script, prints every check as before.
  const verbose = process.argv.includes("--verbose") || !process.stdout.isTTY;
  const orig = console.log;
  let fine = 0;
  let shown = true;
  if (!verbose) {
    console.log = (...a: unknown[]): void => {
      const tagged = /^\s*(?:\x1b\[\d+m)?\[(ok|info|warn|fail)\]/i.exec(String(a[0] ?? ""));
      if (tagged) {
        shown = /warn|fail/i.test(tagged[1]);
        if (!shown) fine++;
      }
      if (shown) orig(...(a as []));
    };
  }
  try {
    for (const check of CHECKS) await check(d);
  } finally {
    console.log = orig;
  }

  const { warnings, failures } = d;
  if (verbose) console.log(`\n  bind ${BIND_HOST}   api :${API_PORT}   mcp :${MCP_HTTP_PORT}`);
  else console.log(`  ${fine} check(s) passed or are for information only (monomem check --setup --verbose lists them).`);
  // A data folder with no database yet (a key or a setting made by another command): every check passes on nothing, so
  // say what is missing and the next step instead of "All good".
  const { DB_PATH } = await import("../config.js");
  // Warnings (e.g. a Windows folder also open to Administrators) do not change that: it is still not set up; they are named after.
  const fresh = !existsSync(DB_PATH) && failures === 0;
  console.log(
    "\n" +
      (fresh
        ? "Verdict: Not set up yet: there is no database, so nothing is saved yet.\nNext step: monomem setup   (connects your AI apps; shows each change and asks first)" +
          (warnings > 0 ? `\nAlso worth a look: ${warnings} [warn] line(s) above.` : "")
        : failures > 0
        ? `Verdict: PROBLEM - ${failures} thing(s) must be fixed${warnings ? `, ${warnings} more worth a look` : ""}. Read the [fail] and [warn] lines above.`
        : warnings > 0
          ? `Verdict: works, but ${warnings} thing(s) are worth a look (see the [warn] lines above).`
          : "Verdict: All good. Nothing needs fixing.")
  );
  if (failures > 0) process.exitCode = 1;
}
