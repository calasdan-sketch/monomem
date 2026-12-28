// `npm run runner -- init`: the runner's first-start step. A runner whose record (data/runner-seen.json) is missing at
// start cannot tell its very first start from a record that was lost, so it refuses, for one validity span, every command
// sent before the start or in the minute after (Ledger in runner.ts). This step is how a person says "no command has run on
// this PC yet": it writes an empty, readable record, so the first start needs no wait. After it, a missing record always
// means a lost one, and the guard is right to start.
//
// Nothing in the store can stand in for it: a store token can delete notes, so "no note says a command ran" proves nothing.
// It is never automatic: a person at a terminal types yes (requireOperator), and it refuses while a runner holds the lock.
// It never overwrites a record that is there, readable or not. Running it after a record was lost would tell the runner
// that nothing ran, so the text before the prompt says not to.

import { closeSync, existsSync, fsyncSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "./config.js";
import { requireOperator } from "./operator-gate.js";
import { acquireLock, releaseLock } from "./runner.js";

export type FirstRecord = "created" | "exists" | "locked";

/** Write an empty, readable record in `dataDir`, unless one is there (never overwritten) or a runner holds the lock. */
export function writeFirstRecord(dataDir: string): FirstRecord {
  const lock = join(dataDir, "runner.lock");
  if (!acquireLock(lock)) return "locked";
  try {
    const p = join(dataDir, "runner-seen.json");
    if (existsSync(p)) return "exists";
    const fd = openSync(p, "wx", 0o600); // fails if one appeared meanwhile
    try {
      writeSync(fd, JSON.stringify({ cmds: [], issued: [], refused: [], notes: [] }));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return "created";
  } finally {
    releaseLock(lock);
  }
}

/** The command. Returns the exit code. `gate` and the folder are for tests; the gate is the terminal + typed yes. */
export async function runnerInit(
  o: { dataDir?: string; gate?: (what: string) => Promise<void>; out?: (t: string) => void; err?: (t: string) => void } = {}
): Promise<number> {
  const dataDir = o.dataDir ?? join(PROJECT_ROOT, "data");
  const out = o.out ?? ((t: string) => console.log(t));
  const err = o.err ?? ((t: string) => console.error(t));
  if (existsSync(join(dataDir, "runner-seen.json"))) {
    out("data/runner-seen.json is there already, so nothing was changed. Start the runner with: npm run runner");
    return 0;
  }
  err("This tells the runner that no command has run on this PC yet, so its first start runs commands at once.");
  err("Do it only when you set the runner up. If the runner's record was lost, do not: the runner then refuses, for six minutes, commands that may have run already.");
  await (o.gate ?? ((what: string) => requireOperator(what)))("Writing an empty data/runner-seen.json");
  const r = writeFirstRecord(dataDir);
  if (r === "locked") {
    err("A runner is running on this PC (data/runner.lock): stop it first. Nothing was changed.");
    return 1;
  }
  out(r === "created" ? "Created data/runner-seen.json. Start the runner with: npm run runner" : "data/runner-seen.json is there already, so nothing was changed.");
  return 0;
}
