// Shared by the sealing tests: see what this process hands to SQLite while it runs, to show that a word never reached the
// database, not even for a moment before it was sealed. A scan of the file afterwards cannot show that: a page written with
// the word and then overwritten is gone from the file once the -wal is copied in.
// It sees, on every connection in this thread: the SQL text of exec and prepare, every bound value (text and bytes, also
// named parameters and statements prepared before it started), and the return values of SQL functions and aggregates
// registered while it runs. om_index_body is allowed to return note text: it fills the body index in an attached
// :memory: database, by design, never a file. It does NOT see worker threads or child processes, SQL functions registered
// before it started, or a word in an encoded form (base64 and the like).
import { DatabaseSync, StatementSync } from "node:sqlite";

export interface SqlSpy {
  /** One line per SQL text, bound value or function result that held a word: where ("run", "fn name", ...) and which word. Never the value. */
  hits: string[];
  /** Put the original methods back. */
  stop(): void;
}

/** SQL functions that may return note text (see above). */
const ALLOWED_FUNCTIONS = new Set(["om_index_body"]);

/**
 * Record every SQL text, bound value (text or bytes) and SQL function result that contains one of `words`, in any letter
 * case, until stop(). `functionsOnly` looks at function results alone (a search, whose own query is a bound value).
 */
export function spySql(words: string[], opts: { functionsOnly?: boolean } = {}): SqlSpy {
  const want = words.map((w) => w.toLowerCase());
  const hits: string[] = [];
  const look = (where: string, v: unknown): void => {
    if (typeof v === "string") {
      const low = v.toLowerCase();
      for (const w of want) if (low.includes(w)) hits.push(`${where}: ${w}`);
    } else if (ArrayBuffer.isView(v)) look(where, Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString("latin1"));
    else if (v && typeof v === "object") for (const x of Object.values(v)) look(where, x);
  };
  const saved: Array<[Record<string, unknown>, string, unknown]> = [];
  const wrap = (proto: object, name: string, change: (orig: (...a: unknown[]) => unknown) => (this: unknown, ...a: unknown[]) => unknown): void => {
    const p = proto as Record<string, unknown>;
    const orig = p[name] as (...a: unknown[]) => unknown;
    saved.push([p, name, orig]);
    p[name] = change(orig);
  };
  const stop = (): void => {
    for (const [p, name, orig] of saved.reverse()) p[name] = orig;
    saved.length = 0;
  };
  const seeing = (name: string) => (orig: (...a: unknown[]) => unknown) =>
    function (this: unknown, ...args: unknown[]): unknown {
      look(name, args);
      return orig.apply(this, args);
    };
  if (!opts.functionsOnly) {
    for (const m of ["exec", "prepare"]) wrap(DatabaseSync.prototype, m, seeing(m));
    for (const m of ["run", "get", "all", "iterate"]) wrap(StatementSync.prototype, m, seeing(m));
  }
  // A function's result goes wherever its SQL puts it (a table in the file, say): look at it, unless it is allowed.
  const results = (name: string, fn: unknown): unknown => {
    if (typeof fn !== "function" || ALLOWED_FUNCTIONS.has(name)) return fn;
    const wrapped = function (this: unknown, ...a: unknown[]): unknown {
      const r = (fn as (...x: unknown[]) => unknown).apply(this, a);
      look(`fn ${name}`, r);
      return r;
    };
    // node:sqlite registers a function for fn.length arguments: keep it, or one that takes arguments stops working.
    Object.defineProperty(wrapped, "length", { value: fn.length });
    return wrapped;
  };
  wrap(DatabaseSync.prototype, "function", (orig) =>
    function (this: unknown, name: unknown, ...rest: unknown[]): unknown {
      const i = rest.findIndex((x) => typeof x === "function");
      if (i >= 0) rest[i] = results(String(name), rest[i]);
      return orig.apply(this, [name, ...rest]);
    }
  );
  wrap(DatabaseSync.prototype, "aggregate", (orig) =>
    function (this: unknown, name: unknown, options: unknown): unknown {
      if (!options || typeof options !== "object" || ALLOWED_FUNCTIONS.has(String(name))) return orig.apply(this, [name, options]);
      const o = { ...(options as Record<string, unknown>) };
      look(`aggregate ${String(name)}`, o.start);
      for (const k of ["step", "result", "inverse"]) if (typeof o[k] === "function") o[k] = results(String(name), o[k]);
      return orig.apply(this, [name, o]);
    }
  );
  // The spy must see what it says it sees, or it would pass a leak without a word: try it once.
  const probe = "sqlspyprobeword";
  want.push(probe);
  const db = new DatabaseSync(":memory:");
  try {
    if (!opts.functionsOnly) db.prepare("SELECT ? AS v").get(probe);
    db.function("sqlspy_probe", (a: unknown, b: unknown) => (a === 1 && b === 2 ? probe : "wrong arguments"));
    db.prepare("SELECT sqlspy_probe(1, 2) AS v").get();
  } finally {
    db.close();
  }
  want.pop();
  const seen = hits.splice(0).filter((h) => h.endsWith(probe));
  if (seen.length !== (opts.functionsOnly ? 1 : 2)) {
    stop();
    throw new Error("the SQL spy did not see a bound value or a function result on this Node version");
  }
  return { hits, stop };
}
