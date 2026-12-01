// S5: SIGKILL a writer in the middle of a burst of saves. A bystander stays connected. After all rounds:
// the store opens, integrity_check is ok, no half-written note (every body ends with its END marker), every ACKED save is present,
// no duplicates, the bystander kept working, and a brand-new server process starts and searches.
import { sleep } from "../lib.mjs";

const BODY = (i, r) => `crash round ${r} note ${i} ` + "payload ".repeat(500) + `END-${r}-${i}`; // about 4 KB

export default {
  id: 5,
  name: "Crash mid-write (SIGKILL a writer)",
  criteria: "integrity ok; 0 half notes; 0 acked saves lost; 0 duplicate titles; bystander saves keep working after each kill; a fresh server opens and searches",
  async run({ adapter, mkHome, quick }) {
    const ROUNDS = quick ? 4 : 12, BURST = 400;
    const home = mkHome("s5");
    const by = await adapter.open({ home, client: "bystander" });
    const acked = []; let sent = 0, byOk = 0, byFail = 0; const recov = [];
    for (let r = 0; r < ROUNDS; r++) {
      const v = await adapter.open({ home, client: `victim-${r}` });
      // even rounds: sequential like a real agent (save, wait, save). odd rounds: 60 saves sent at once, so several are in flight at the kill.
      const one = async (i) => {
        sent++;
        const x = await v.save({ title: `r${r}-n${i}`, body: BODY(i, r) }).catch(() => null);
        if (x?.ok) acked.push(`r${r}-n${i}`);
        return !!x?.ok;
      };
      const job = r % 2 ? Promise.all(Array.from({ length: 60 }, (_, i) => one(i))) : (async () => { for (let i = 0; i < BURST && (await one(i)); i++); })();
      await sleep(80 + ((r * 53) % 400)); // kill at a different point in the burst each round
      await v.kill();
      await job;
      const t = performance.now();
      const s = await by.save({ title: `by-${r}`, body: `bystander after kill ${r} END-by-${r}` });
      recov.push(performance.now() - t);
      s.ok ? byOk++ : byFail++;
    }
    await by.close();
    const { integrity, notes } = adapter.inspect(home);
    const titles = new Map(); for (const n of notes) titles.set(n.title, (titles.get(n.title) ?? 0) + 1);
    const half = notes.filter((n) => !/END-[\w-]+$/.test(n.body ?? "")).length;
    const lostAcked = acked.filter((t) => !titles.has(t)).length;
    const dups = [...titles.values()].filter((c) => c > 1).length;
    const stored = notes.filter((n) => /^r\d+-n\d+$/.test(n.title)).length;
    const fresh = await adapter.open({ home, client: "fresh" });
    const q = await fresh.search("bystander");
    await fresh.close();
    const m = { rounds: ROUNDS, burst: BURST, sent, acked: acked.length, stored_victim_notes: stored, in_flight_but_committed: stored - acked.length, lost_acked: lostAcked, half_notes: half, duplicate_titles: dups, integrity, bystander_ok: byOk, bystander_failed: byFail, bystander_first_save_after_kill_ms_max: Math.round(Math.max(...recov)), fresh_server_search_ok: q.ok && q.results.length >= ROUNDS };
    const pass = integrity === "ok" && half === 0 && lostAcked === 0 && dups === 0 && byFail === 0 && m.fresh_server_search_ok;
    return { pass, metrics: m, notes: [
      `${ROUNDS} kills, ${sent} saves sent, ${acked.length} acked, ${stored} stored (${stored - acked.length} committed but killed before the reply), lost acked ${lostAcked}, half notes ${half}, integrity ${integrity}`,
      `bystander: ${byOk}/${ROUNDS} saves ok right after a kill (slowest ${m.bystander_first_save_after_kill_ms_max} ms); fresh server search ${m.fresh_server_search_ok ? "ok" : "FAILED"}`,
    ] };
  },
};
