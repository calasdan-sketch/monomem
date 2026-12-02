// S7: throughput. For N = 1, 2, 5, 10 writer processes on one store (pre-seeded with SEED notes):
//   save phase   : every process saves K notes back to back          -> saves/sec for the whole group, per-call p50/p95
//   search phase : every process runs K keyword searches back to back -> searches/sec, per-call p50/p95
//   mixed phase  : (N=10 only) 5 processes save while 5 search at once
// Numbers are for this machine and one run; they are a baseline for comparison, not a promise.
import { dist, openMany, closeAll } from "../lib.mjs";

const WORDS = ["deploy", "database", "cache", "queue", "auth", "billing", "search", "index", "worker", "retry", "timeout", "config"];
const body = (i, k) => `${WORDS[(i + k) % 12]} ${WORDS[(i * 3 + k) % 12]} ${WORDS[(k * 5 + 1) % 12]} note ${i}-${k} ` + "filler text ".repeat(20);
const CEILING_SEARCH_P95_MS = 1000; // sanity ceiling for a pass: a search that takes over a second under 10 writers would be a failure for an agent

async function run1(adapter, mkHome, N, K, SEED) {
  const home = mkHome(`s7-n${N}`);
  // Seed through separate short-lived writers: one writer is capped at 500 writes an hour by the flood guard (see the probe below).
  const seeders = await openMany(adapter, home, 5, "seed");
  await Promise.all(seeders.map(async (w, i) => { for (let k = 0; k < Math.ceil(SEED / 5); k++) await w.save({ title: `seed-${i}-${k}`, body: body(i, k) }); }));
  await closeAll(seeders);
  const ws = await openMany(adapter, home, N, "t");
  // save phase
  const saveMs = []; let saveErr = 0;
  let t = performance.now();
  await Promise.all(ws.map(async (w, i) => { for (let k = 0; k < K; k++) { const r = await w.save({ title: `tp-${i}-${k}`, body: body(i + 7, k) }); r.ok ? saveMs.push(r.ms) : saveErr++; } }));
  const saveSec = (performance.now() - t) / 1000;
  // search phase
  const searchMs = []; let searchErr = 0;
  t = performance.now();
  await Promise.all(ws.map(async (w, i) => { for (let k = 0; k < K; k++) { const r = await w.search(`${WORDS[(i + k) % 12]} ${WORDS[(k * 7) % 12]}`, { limit: 10 }); r.ok ? searchMs.push(r.ms) : searchErr++; } }));
  const searchSec = (performance.now() - t) / 1000;
  // mixed phase
  let mixed = null;
  if (N >= 10) {
    const mS = [], mQ = []; let err = 0; let wEnd = 0, rEnd = 0;
    t = performance.now();
    await Promise.all(ws.map(async (w, i) => {
      for (let k = 0; k < K; k++) {
        if (i % 2 === 0) { const r = await w.save({ title: `mx-${i}-${k}`, body: body(i + 3, k) }); r.ok ? mS.push(r.ms) : err++; wEnd = Math.max(wEnd, performance.now() - t); }
        else { const r = await w.search(`${WORDS[(i + k) % 12]} ${WORDS[(k * 7) % 12]}`, { limit: 10 }); r.ok ? mQ.push(r.ms) : err++; rEnd = Math.max(rEnd, performance.now() - t); }
      }
    }));
    // each side is timed until its own last call, so the faster side is not diluted by the slower one
    mixed = { writers: N / 2, readers: N / 2, saves_per_sec: Math.round(mS.length / (wEnd / 1000)), searches_per_sec: Math.round(mQ.length / (rEnd / 1000)), save_ms: dist(mS), search_ms: dist(mQ), errors: err };
  }
  await closeAll(ws);
  const { integrity, notes } = adapter.inspect(home);
  const stored = notes.filter((n) => n.title.startsWith("tp-")).length;
  return {
    N, seed_notes: notes.filter((n) => n.title.startsWith("seed-")).length, K,
    saves_per_sec: Math.round(saveMs.length / saveSec), save_ms: dist(saveMs), save_errors: saveErr, saves_stored: stored, saves_expected: N * K,
    searches_per_sec: Math.round(searchMs.length / searchSec), search_ms: dist(searchMs), search_errors: searchErr, mixed, integrity,
  };
}

/** One writer saves until the server refuses it: where the per-writer flood guard trips. */
async function floodProbe(adapter, mkHome) {
  const home = mkHome("s7-flood");
  const w = await adapter.open({ home, client: "flood-probe" });
  let n = 0, err = "";
  const t = performance.now();
  for (; n < 700; n++) { const r = await w.save({ title: `f-${n}`, body: body(1, n) }); if (!r.ok) { err = String(r.error).slice(0, 120); break; } }
  const sec = (performance.now() - t) / 1000;
  await w.close();
  return { writes_accepted_before_refusal: n, refusal: err, single_writer_saves_per_sec: Math.round(n / sec) };
}

export default {
  id: 7,
  name: "Throughput under N writer processes",
  criteria: `0 errors, every acked save stored, integrity ok, and search p95 <= ${CEILING_SEARCH_P95_MS} ms at every N (a sanity ceiling, not a target); the numbers are the result`,
  async run({ adapter, mkHome, quick }) {
    const K = quick ? 20 : 100, SEED = quick ? 100 : 500;
    const rows = [];
    for (const N of [1, 2, 5, 10]) rows.push(await run1(adapter, mkHome, N, K, SEED));
    const bad = rows.filter((r) => r.save_errors || r.search_errors || r.saves_stored !== r.saves_expected || r.integrity !== "ok" || r.search_ms.p95 > CEILING_SEARCH_P95_MS || (r.mixed && r.mixed.errors));
    const flood = await floodProbe(adapter, mkHome);
    return { pass: bad.length === 0, metrics: { K, SEED, rows, flood_guard: flood }, notes: [
      `one writer, saves until refused: ${flood.writes_accepted_before_refusal} accepted at ${flood.single_writer_saves_per_sec}/s, then: ${flood.refusal}`,
      ...rows.map((r) => `N=${r.N}: saves ${r.saves_per_sec}/s (p50 ${r.save_ms.p50} ms, p95 ${r.save_ms.p95} ms), searches ${r.searches_per_sec}/s (p50 ${r.search_ms.p50} ms, p95 ${r.search_ms.p95} ms), errors ${r.save_errors + r.search_errors}, stored ${r.saves_stored}/${r.saves_expected}`),
      ...rows.filter((r) => r.mixed).map((r) => `mixed N=${r.N} (${r.mixed.writers} writers + ${r.mixed.readers} readers): saves ${r.mixed.saves_per_sec}/s p95 ${r.mixed.save_ms.p95} ms, searches ${r.mixed.searches_per_sec}/s p95 ${r.mixed.search_ms.p95} ms`),
      `store size before measuring: about ${SEED} seed notes; ${K} saves and ${K} searches per process per phase`,
    ] };
  },
};
