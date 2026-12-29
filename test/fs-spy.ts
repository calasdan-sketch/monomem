// Shared by the sealing tests: see what this process writes to files through node:fs while it runs, so a word that went
// into a file and out again (a temp file written, then deleted) is caught, which a scan of the folders afterwards cannot.
// It sees writeFile, appendFile and write (sync, callback and promise forms, and so write streams) and the source of
// copyFileSync. It does NOT see SQLite's own writes (the SQL spy, test/sql-spy.ts, covers what goes into SQLite),
// FileHandle.write (src/ does not use it), worker threads or child processes.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

export interface FsSpy {
  /** One line per write that held a word: the call, the file (or fd) and the word. Never the data. */
  hits: string[];
  /** Put the original functions back. */
  stop(): void;
}

const MAX_COPY_SCAN = 32 * 1024 * 1024;

/** Record every write (text or bytes) this process makes to a file that contains one of `words`, in any letter case, until stop(). */
export function spyFsWrites(words: string[]): FsSpy {
  const want = words.map((w) => w.toLowerCase());
  const hits: string[] = [];
  const text = (v: unknown): string | null =>
    typeof v === "string" ? v : ArrayBuffer.isView(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("latin1") : null;
  const look = (call: string, where: unknown, data: unknown): void => {
    const t = text(data)?.toLowerCase();
    if (t) for (const w of want) if (t.includes(w)) hits.push(`${call} ${typeof where === "number" ? `fd ${where}` : String(where)}: ${w}`);
  };
  const realRead = fs.readFileSync;
  const saved: Array<[Record<string, unknown>, string, unknown]> = [];
  const wrap = (obj: object, name: string, onCall: (args: unknown[]) => void): void => {
    const o = obj as Record<string, unknown>;
    const orig = o[name] as (...a: unknown[]) => unknown;
    saved.push([o, name, orig]);
    o[name] = function (this: unknown, ...args: unknown[]): unknown {
      try {
        onCall(args);
      } catch {
        /* looking must never break the write */
      }
      return orig.apply(this, args);
    };
  };
  for (const name of ["writeFileSync", "appendFileSync", "writeSync", "writeFile", "appendFile", "write"]) wrap(fs, name, (a) => look(name, a[0], a[1]));
  for (const name of ["writeFile", "appendFile"]) wrap(fs.promises, name, (a) => look(`promises.${name}`, a[0], a[1]));
  wrap(fs, "copyFileSync", (a) => {
    const st = fs.statSync(a[0] as string);
    if (st.isFile() && st.size <= MAX_COPY_SCAN) look("copyFileSync", a[1], realRead(a[0] as string));
  });
  syncBuiltinESMExports();
  return {
    hits,
    stop: () => {
      for (const [o, name, orig] of saved.reverse()) o[name] = orig;
      saved.length = 0;
      syncBuiltinESMExports();
    },
  };
}
