// S1: N separate server processes (N=2,5,10) write to ONE store at the same time.
// Part A: each writer saves K unique notes, then edits its own notes in place.   -> lost writes, duplicates, errors
// Part B: all N read one shared note, then all append to it at once with no if_rev. -> auto-CAS must let 1 win and refuse N-1,
//         and every accepted append must be in the final text (no silent overwrite).
import { openMany, closeAll } from "../lib.mjs";

const NS = [2, 5, 10];

async function oneN(adapter, mkHome, N, K, ROUNDS) {
  const home = mkHome(`s1-n${N}`);
  const ws = await openMany(adapter, home, N, "w");
  const errors = [];
  // Part A
  const t0 = performance.now();
  const acked = await Promise.all(ws.map(async (w, i) => {
    const mine = [];
    for (let k = 0; k < K; k++) {
      const title = `w${i}-n${k}`;
      const r = await w.save({ title, body: `writer ${i} note ${k} token${i}x${k} ${"lorem ".repeat(10)}` });
      if (r.ok) mine.push({ title, id: r.id }); else errors.push(`save ${title}: ${r.error}`);
    }
    for (const m of mine.slice(0, 5)) { // edit own notes in place (no clash expected: nobody else touches them)
      const e = await w.edit(m.id, { append: ` edited-by-${i}` });
      if (!e.ok) errors.push(`own edit ${m.title}: ${e.error}`);
      else m.edited = true;
    }
    return mine;
  }));
  const writeSec = (performance.now() - t0) / 1000;
  // Part B
  const sh = await ws[0].save({ title: "shared-note", body: "shared base" });
  let accepted = 0, refusedStale = 0, otherErr = 0; const acceptedTags = [];
  for (let r = 0; r < ROUNDS; r++) {
    await Promise.all(ws.map((w) => w.read(sh.id))); // every window is shown the current rev
    const res = await Promise.all(ws.map((w, i) => w.edit(sh.id, { append: ` [r${r}w${i}]` }).then((e) => ({ e, tag: `[r${r}w${i}]` }))));
    for (const { e, tag } of res) {
      if (e.ok) { accepted++; acceptedTags.push(tag); } else if (e.stale) refusedStale++; else { otherErr++; errors.push(`shared edit: ${e.error}`); }
    }
  }
  await closeAll(ws);
  const { integrity, notes } = adapter.inspect(home);
  // verify
  const expected = acked.flat();
  const byTitle = new Map(); for (const n of notes) byTitle.set(n.title, [...(byTitle.get(n.title) ?? []), n]);
  const lost = expected.filter((m) => !byTitle.has(m.title)).length;
  const dups = [...byTitle.entries()].filter(([t, v]) => v.length > 1 && t !== "shared-note").length;
  const failedSaves = N * K - expected.length;
  const lostEdits = acked.flat().filter((m) => m.edited && !(byTitle.get(m.title)?.[0]?.body ?? "").includes("edited-by-")).length;
  const sharedBody = byTitle.get("shared-note")?.[0]?.body ?? "";
  const silentOverwrites = acceptedTags.filter((t) => !sharedBody.includes(t)).length;
  const pass = lost === 0 && dups === 0 && failedSaves === 0 && lostEdits === 0 && silentOverwrites === 0 && otherErr === 0 && accepted === ROUNDS && refusedStale === ROUNDS * (N - 1) && integrity === "ok";
  return {
    N, pass,
    saves_attempted: N * K, saves_acked: expected.length, lost_writes: lost, failed_saves: failedSaves, duplicate_titles: dups, lost_edits: lostEdits,
    blind_edits_attempted: ROUNDS * N, blind_accepted: accepted, blind_refused_stale: refusedStale, blind_other_errors: otherErr, silent_overwrites: silentOverwrites,
    integrity, write_phase_sec: Math.round(writeSec * 10) / 10, sample_errors: errors.slice(0, 3),
  };
}

export default {
  id: 1,
  name: "Concurrent writer processes on one store",
  criteria: "per N: 0 lost writes, 0 failed saves, 0 duplicate titles, 0 lost edits; per blind-edit round exactly 1 accepted and N-1 refused as stale; every accepted edit present in final text; integrity ok",
  async run({ adapter, mkHome, quick }) {
    const K = quick ? 6 : 20, ROUNDS = quick ? 2 : 5;
    const rows = [];
    for (const N of NS) rows.push(await oneN(adapter, mkHome, N, K, ROUNDS));
    const notes = rows.map((r) => `N=${r.N}: ${r.saves_acked}/${r.saves_attempted} saves stored, lost ${r.lost_writes}, dup ${r.duplicate_titles}, lost edits ${r.lost_edits}; blind edits: ${r.blind_accepted} accepted / ${r.blind_refused_stale} refused / ${r.blind_other_errors} other, silent overwrites ${r.silent_overwrites}; integrity ${r.integrity}${r.sample_errors.length ? "; errors e.g. " + r.sample_errors.join(" | ") : ""}`);
    return { pass: rows.every((r) => r.pass), metrics: { K, ROUNDS, rows }, notes };
  },
};
