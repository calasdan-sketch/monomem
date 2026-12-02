// S2: time to visibility. Writer A saves a note; reader B (another process) polls until it sees it.
// Lag = time from A's save reply to the end of B's first call that contains the note. polls = B calls needed (1 = seen at once).
// Two paths: memory_search (title token) and memory_catch_up (change feed).
import { dist, openMany, closeAll } from "../lib.mjs";

const MAX_POLLS = 200;

export default {
  id: 2,
  name: "Time to visibility (writer A -> reader B)",
  criteria: "every note seen by B through search and through catch_up within 200 polls; median polls = 1 (visible at once)",
  async run({ adapter, mkHome, quick }) {
    const REPS = quick ? 10 : 50;
    const home = mkHome("s2");
    const [A, B] = await openMany(adapter, home, 2, "vis");
    await B.catchUp(); // first call resets the marker; later calls are deltas
    const searchLag = [], searchPolls = [], feedLag = [], feedPolls = []; let missS = 0, missF = 0;
    for (let i = 0; i < REPS; i++) {
      const tok = `vis${i}qz${Math.random().toString(36).slice(2, 8)}`;
      const s = await A.save({ title: `note ${tok}`, body: `visibility probe ${tok}` });
      const tAck = performance.now();
      // search path
      let polls = 0, seen = false;
      while (polls < MAX_POLLS && !seen) { polls++; const r = await B.search(tok); seen = r.results.some((x) => x.id === s.id); }
      if (seen) { searchLag.push(performance.now() - tAck); searchPolls.push(polls); } else missS++;
      // feed path (the first catch_up after the save should already list it)
      polls = 0; seen = false;
      while (polls < MAX_POLLS && !seen) { polls++; const r = await B.catchUp(); seen = JSON.stringify(r.data?.changes?.recent ?? []).includes(tok); }
      if (seen) { feedLag.push(performance.now() - tAck); feedPolls.push(polls); } else missF++;
    }
    await closeAll([A, B]);
    const m = { reps: REPS, search_lag_ms: dist(searchLag), search_polls: dist(searchPolls), search_missed: missS, catch_up_lag_ms: dist(feedLag), catch_up_polls: dist(feedPolls), catch_up_missed: missF };
    const pass = missS === 0 && missF === 0 && m.search_polls.p50 === 1 && m.catch_up_polls.p50 === 1;
    return { pass, metrics: m, notes: [
      `search: p50 ${m.search_lag_ms.p50} ms, p95 ${m.search_lag_ms.p95} ms (one call incl. round trip), polls p50 ${m.search_polls.p50} max ${m.search_polls.max}, missed ${missS}`,
      `catch_up: p50 ${m.catch_up_lag_ms.p50} ms, p95 ${m.catch_up_lag_ms.p95} ms, polls p50 ${m.catch_up_polls.p50} max ${m.catch_up_polls.max}, missed ${missF}`,
      "lag includes B's own call time, so it is an upper bound on propagation; the store is one SQLite file, so there is no replication step.",
    ] };
  },
};
