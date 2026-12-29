// Shared by the key-file tests: make one key file unreadable for chosen looks, in this process, without touching the file.
// fs.statSync, fs.existsSync and fs.readFileSync are replaced for that one path (syncBuiltinESMExports, so the named imports
// in src see it too). existsSync answers false on any failure, as the real one does: that is how old code read a busy file.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { forgetKeyFileFailures } from "../src/crypto.js";

export type Look = "stat" | "exists" | "read";

/**
 * Run `fn` while the file at `p` cannot be looked at on the looks for which `busy` answers an error code ("EBUSY" for
 * true; false or undefined lets the look through). `n` counts every look at that file from 1. Works for async `fn` too.
 * On the way out the real functions are back, and the key module's memory of failures is cleared (forgetKeyFileFailures), so
 * a test that makes the file readable again sees it at once; `remember` keeps that memory (a test of the memory itself).
 */
export function keyBusy<T>(p: string, busy: (n: number, look: Look) => boolean | string | undefined, fn: () => T, opts: { remember?: boolean } = {}): T {
  const real = { statSync: fs.statSync, existsSync: fs.existsSync, readFileSync: fs.readFileSync };
  let n = 0;
  const fault = (path: unknown, look: Look): string | null => {
    if (String(path) !== p) return null;
    const r = busy(++n, look);
    return r === true ? "EBUSY" : typeof r === "string" ? r : null;
  };
  const err = (code: string, look: Look): Error => Object.assign(new Error(`${code}: injected by the test, ${look} '${p}'`), { code });
  Object.assign(fs, {
    statSync: (path: string, ...a: unknown[]) => {
      const code = fault(path, "stat");
      if (code) throw err(code, "stat");
      return (real.statSync as (...x: unknown[]) => unknown)(path, ...a);
    },
    existsSync: (path: string) => (fault(path, "exists") ? false : real.existsSync(path)),
    readFileSync: (path: string, ...a: unknown[]) => {
      const code = fault(path, "read");
      if (code) throw err(code, "read");
      return (real.readFileSync as (...x: unknown[]) => unknown)(path, ...a);
    },
  });
  syncBuiltinESMExports();
  const restore = (): void => {
    Object.assign(fs, real);
    syncBuiltinESMExports();
    if (!opts.remember) forgetKeyFileFailures();
  };
  let out: T;
  try {
    out = fn();
  } catch (e) {
    restore();
    throw e;
  }
  if (out instanceof Promise) return out.finally(restore) as T;
  restore();
  return out;
}

/**
 * The id of a process that has stopped: an aside key or a temp copy named after it counts as a leftover. Checked with
 * process.kill(pid, 0) (ESRCH: no such process), because Windows can give the same id to a new process at once; spawns
 * again if it was taken.
 */
export function stoppedPid(): number {
  for (let i = 0; i < 20; i++) {
    const pid = spawnSync(process.execPath, ["-e", ""]).pid;
    if (!pid) continue;
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ESRCH") return pid;
    }
  }
  throw new Error("could not find the id of a stopped process");
}
