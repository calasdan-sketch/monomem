import { Store } from "./store.js";
import { missingKeyFile } from "./errors.js";
import { keyFileProblem, missingKeyAdvice } from "./crypto.js";
import { busyBudgetMs, setBusyBudget } from "./store/write-lock.js";
// A database that will not open: say which file, what likely happened, and what to do, in plain words.
export function describeDbFailure(path: string, err: unknown): { problem: string; fix: string } {
  const msg = err instanceof Error ? err.message : String(err);
  const key = missingKeyFile(err);
  // A database backup is no help here: it is sealed with the same key. Only the key file brings the bodies back.
  if (key) return { problem: `the key file ${key} is missing, so the encrypted note bodies cannot be read`, fix: missingKeyAdvice(key) };
  // A key file that is there but cannot be read, or a link to nothing: about the key and the way out, not "database".
  const unreadable = keyFileProblem(err);
  if (unreadable) return { problem: `the encryption key file ${unreadable.path} ${unreadable.state}, so the notes cannot be opened`, fix: unreadable.advice };
  if (/newer|schema/i.test(msg) && /v\d+|version/i.test(msg)) {
    return {
      problem: `database problem at ${path}: ${msg}`,
      fix: "This file was last used by a newer Monomem. Install the newest version (npm install -g monomem@latest), or restore an older copy of the file (monomem makes <file>.pre-v*-backup copies when it upgrades).",
    };
  }
  if (/malformed|corrupt|not a database|disk image|file is encrypted/i.test(msg)) {
    return {
      problem: `database problem at ${path}: the file looks damaged (${msg})`,
      fix: `Stop Monomem (monomem stop, and close the apps that use it). If you have a backup (monomem backup makes them), run: monomem backup restore <backup folder>  (it moves the damaged ${path} aside, with its -wal / -shm, and puts the backup in place). If not, move ${path} (and any state.db-wal / state.db-shm beside it) to a safe folder, then start Monomem again for a fresh empty one. Do not delete the damaged file until you are sure.`,
    };
  }
  if (/locked|busy/i.test(msg)) {
    return { problem: `database problem at ${path}: the file is locked (${msg})`, fix: "Another Monomem is probably running. Stop it (monomem stop), or wait a moment, then try again." };
  }
  if (/EACCES|EPERM|permission|readonly|read-only/i.test(msg)) {
    return { problem: `database problem at ${path}: no permission (${msg})`, fix: `Make sure your user can read and write ${path} and the folder it is in.` };
  }
  return { problem: `database problem at ${path}: ${msg}`, fix: "Run  monomem check --setup  for more detail. If it keeps happening, restore a backup over the file (monomem backup makes them; put one back with: monomem backup restore <backup folder>)." };
}

/**
 * The HTTP server's lock wait. node:sqlite waits on the event loop, so while one request waits for another program's lock
 * every connected agent and /health wait too: keep it short and answer "busy, retry" (REST 503, MCP tool error). The CLI and
 * the stdio server keep the Store's 20 s (1.5.0, round 2 U-09).
 */
export const SERVER_BUSY_TIMEOUT_MS = 2000;

/**
 * The server's TOTAL lock-wait budget per write. Without it a server write kept the 60 s default of MONOMEM_BUSY_RETRY_MS:
 * the 2 s wait was extended while any other program committed, and retried once more after a stall (two 2 s waits, ~4.5 s
 * on Windows), all on the event loop. One wait unless the operator set MONOMEM_BUSY_RETRY_MS.
 */
export function serverBusyBudgetMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.MONOMEM_BUSY_RETRY_MS;
  return raw === undefined || raw.trim() === "" ? SERVER_BUSY_TIMEOUT_MS : busyBudgetMs(env);
}

/** Open the database for a server; if it cannot be opened, say why and what to do, and stop (instead of a stack trace). */
export function openStoreOrExit(path: string, opts: { busyTimeoutMs?: number; busyBudgetMs?: number } = {}): Store {
  try {
    const store = new Store(path, opts);
    // The budget is kept beside the connection, not in Store (src/store.ts is at its size limit; see file-size-ratchet).
    if (opts.busyBudgetMs !== undefined) setBusyBudget(store.db, opts.busyBudgetMs);
    return store;
  } catch (e) {
    const d = describeDbFailure(path, e);
    console.error(`[monomem] ${d.problem}`);
    console.error(`[monomem] Fix: ${d.fix}`);
    process.exit(1);
  }
}
