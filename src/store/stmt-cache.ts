import type { DatabaseSync, StatementSync } from "node:sqlite";

/** One prepared statement per SQL text (parsing the FTS join on every search is measurable at 1 ms scale). ponytail: 64-entry cap, cleared when full. */
export function prepCached(db: DatabaseSync, cache: Map<string, StatementSync>, sql: string): StatementSync {
  let st = cache.get(sql);
  if (st === undefined) {
    if (cache.size >= 64) cache.clear();
    st = db.prepare(sql);
    cache.set(sql, st);
  }
  return st;
}
