// `npm run runner -- init`: a setup step that writes the runner's record (data/runner-seen.json) before its first start.
//
// A runner whose record is missing at start cannot tell its very first start from a record that was lost, so it refuses,
// for one validity span, every command sent before the start or in the minute after (Ledger in runner.ts). init writes an
// empty record that carries the same rule, starting now: until now + the span, every command sent before now + one minute
// is refused. That is right whatever happened before: init refuses while a runner holds the lock, so any command a runner
// ran was sent before now plus that minute, and is too old to run by the time the rule ends. So init is safe at any time,
// also after a lost record (a pseudo-terminal passes the typed yes, and that no longer matters). Run a few minutes before
// the first start, it means the first start refuses nothing.
//
// Nothing in the store stands in for it: a store token can delete notes, so "no note says a command ran" proves nothing.
// It never overwrites a record that is there, readable or not.

import { closeSync, existsSync, fsyncSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "./config.js";
import { requireOperator } from "./operator-gate.js";
import { FUTURE_SKEW_MS, acquireLock, releaseLock, validitySpanMs } from "./runner.js";

export type FirstRecord = "created" | "exists" | "locked";

/**
 * Write an empty, readable record in `dataDir` that starts the lost-record rule at `now`, unless one is there (never
 * overwritten) or a runner holds the lock.
 */
export function writeFirstRecord(dataDir: string, now: number = Date.now()): FirstRecord {
  const lock = join(dataDir, "runner.lock");
  if (!acquireLock(lock)) return "locked";
  try {
    const p = join(dataDir, "runner-seen.json");
    if (existsSync(p)) return "exists";
    const fd = openSync(p, "wx", 0o600); // fails if one appeared meanwhile
    try {
      writeSync(fd, JSON.stringify({ cmds: [], issued: [], refused: [], notes: [], lost: { from: now, until: now + validitySpanMs() } }));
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
  o: { dataDir?: string; gate?: (what: string) => Promise<void>; out?: (t: string) => void; err?: (t: string) => void; now?: () => number } = {}
): Promise<number> {
  const dataDir = o.dataDir ?? join(PROJECT_ROOT, "data");
  const out = o.out ?? ((t: string) => console.log(t));
  const err = o.err ?? ((t: string) => console.error(t));
  if (existsSync(join(dataDir, "runner-seen.json"))) {
    out("data/runner-seen.json is there already, so nothing was changed. Start the runner with: npm run runner");
    return 0;
  }
  err("This writes an empty record of the commands this PC has run. The runner cannot know what ran before it, so for six minutes from now it refuses commands sent before now or in the minute after, as after a lost record. It is safe to run at any time.");
  await (o.gate ?? ((what: string) => requireOperator(what, undefined, "setup-step")))("Writing an empty data/runner-seen.json");
  const now = (o.now ?? Date.now)();
  const r = writeFirstRecord(dataDir, now);
  if (r === "locked") {
    err("A runner is running on this PC (data/runner.lock): stop it first. Nothing was changed.");
    return 1;
  }
  if (r === "exists") {
    out("data/runner-seen.json is there already, so nothing was changed.");
    return 0;
  }
  const iso = (ms: number): string => new Date(ms).toISOString();
  out(`Created data/runner-seen.json. Until ${iso(now + validitySpanMs())} the runner refuses commands sent before ${iso(now + FUTURE_SKEW_MS)}. Start it with: npm run runner`);
  return 0;
}
