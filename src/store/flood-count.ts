// The flood guard's count of an agent's write rides in that write's own transaction: one lock wait per write, not two.
//
// Before, floodGate inserted the write_rate row in a transaction of its own, then the note took the lock again; in a crowd
// every agent write queued twice for the lock (about twice the wait). Now floodGate only notes the attempt here, and the
// next write transaction this Store opens (beginWrite, under the lock it takes anyway) inserts it first.
//
// What a refused attempt counts: the guard is there to stop an agent that floods, and an agent that floods with refused writes
// (invalid, held for review, stale) floods too, so every attempt that passed floodGate counts, as it did before:
//  - refused inside the write transaction (a stale rev, a refusal decided under the lock): the count goes in before a
//    SAVEPOINT, and the rollback goes back to that savepoint and commits the count alone. Same lock, no second wait.
//  - held for review (quarantine): the hold is a write transaction of its own, and the count rides in it.
//  - refused before any lock (a validation error): the attempt waits here and goes in with this Store's next write
//    transaction, whoever's it is (the row keeps its writer and time). The pause decision counts these waiting attempts
//    too, so a flood of refused writes still pauses the agent at once. A process that ends first loses only these rows.
// Inside a caller's transaction (a consolidation, a rollback) the row is inserted at once and lives or dies with it, as before.

import type { Store } from "../store.js";

const SAVEPOINT = "monomem_flood_count";
const waiting = new WeakMap<Store, Array<{ w: string; at: string }>>();
/** Stores whose open transaction holds counts under SAVEPOINT (a ROLLBACK then keeps them). */
const counted = new WeakSet<Store>();

function insert(s: Store, rows: Array<{ w: string; at: string }>): void {
  const st = s.db.prepare("INSERT INTO write_rate (writer, at) VALUES (?, ?)");
  for (const r of rows) st.run(r.w, r.at);
  s.bookkeepingChanges += rows.length;
}

/** floodGate: count one write attempt by `w` (see above for when it reaches the table). */
export function recordAttempt(s: Store, w: string, at: string): void {
  if (s.db.isTransaction) return insert(s, [{ w, at }]);
  const list = waiting.get(s) ?? [];
  list.push({ w, at });
  waiting.set(s, list);
}

/** Attempts by `w` since `sinceIso` that are not in the table yet (the pause decision adds them to its count). */
export function waitingCount(s: Store, w: string, sinceIso: string): number {
  return (waiting.get(s) ?? []).filter((r) => r.w === w && r.at >= sinceIso).length;
}

/** beginWrite, under the lock: insert the waiting attempts first, then a savepoint so a refusal can keep them. */
export function flushAttempts(s: Store): void {
  counted.delete(s);
  const list = waiting.get(s);
  if (!list?.length) return;
  waiting.delete(s);
  insert(s, list);
  s.db.exec(`SAVEPOINT ${SAVEPOINT}`);
  counted.add(s);
}

/**
 * rollbackTx: a whole-transaction ROLLBACK of a transaction that carries counts undoes everything after the savepoint and
 * commits the counts. True when done; false (the caller runs its plain ROLLBACK) when there is nothing to keep or it failed.
 */
export function rollbackKeepingCount(s: Store, sql: string): boolean {
  if (sql !== "ROLLBACK" || !counted.has(s)) return false;
  counted.delete(s);
  try {
    s.db.exec(`ROLLBACK TO ${SAVEPOINT}; RELEASE ${SAVEPOINT}; COMMIT`);
    return true;
  } catch {
    return !s.db.isTransaction; // the COMMIT may have ended it anyway; otherwise the plain ROLLBACK runs
  }
}
