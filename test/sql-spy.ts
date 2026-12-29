// Shared by the sealing tests: see every SQL text and bound value this process hands to SQLite while it runs, to show
// that a word never reached the database, not even for a moment before it was sealed. A scan of the file afterwards
// cannot show that: a page written with the word and then overwritten is gone from the file once the -wal is copied in.
// Text reaches the database file only this way. The one SQL function that returns note text (om_index_body) fills the
// body index in an attached :memory: database, by design; the spy does not see it, and it is never in a file.
import { DatabaseSync, StatementSync } from "node:sqlite";

export interface SqlSpy {
  /** One line per SQL text or bound value that held a word: where ("run", "exec", ...) and which word. Never the value. */
  hits: string[];
  /** Put the original methods back. */
  stop(): void;
}

/** Record every SQL text or bound value (text or bytes) that contains one of `words`, in any letter case, until stop(). */
export function spySql(words: string[]): SqlSpy {
  const want = words.map((w) => w.toLowerCase());
  const hits: string[] = [];
  const look = (where: string, v: unknown): void => {
    if (typeof v === "string") {
      const low = v.toLowerCase();
      for (const w of want) if (low.includes(w)) hits.push(`${where}: ${w}`);
    } else if (v instanceof Uint8Array) look(where, Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("latin1"));
    else if (v && typeof v === "object") for (const x of Object.values(v)) look(where, x);
  };
  const saved: Array<[Record<string, unknown>, string, unknown]> = [];
  const wrap = (proto: object, name: string): void => {
    const p = proto as Record<string, unknown>;
    const orig = p[name] as (...a: unknown[]) => unknown;
    saved.push([p, name, orig]);
    p[name] = function (this: unknown, ...args: unknown[]): unknown {
      look(name, args);
      return orig.apply(this, args);
    };
  };
  const stop = (): void => {
    for (const [p, name, orig] of saved.reverse()) p[name] = orig;
    saved.length = 0;
  };
  for (const m of ["exec", "prepare"]) wrap(DatabaseSync.prototype, m);
  for (const m of ["run", "get", "all", "iterate"]) wrap(StatementSync.prototype, m);
  // The spy must see a bound value, or it would pass a leak without a word: try it once.
  const probe = "sqlspyprobeword";
  want.push(probe);
  const db = new DatabaseSync(":memory:");
  try {
    db.prepare("SELECT ? AS v").get(probe);
  } finally {
    db.close();
  }
  want.pop();
  if (!hits.splice(0).some((h) => h.endsWith(probe))) {
    stop();
    throw new Error("the SQL spy did not see a bound value on this Node version");
  }
  return { hits, stop };
}
