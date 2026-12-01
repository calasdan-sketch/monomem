// S6: stale facts. A fact changes; what does a search return afterwards?
//   A  edit in place (memory_save id + old_text/new_text)                 -> stale text must be gone, new text present
//   B  a second chat saves a NEWER note on the same subject, nothing replaced -> newest must rank first; reply should warn about the older note
//   C  replace flow (preview, then confirm from an agent)                 -> reported: by default only a person may confirm, so the old note stays visible
import { closeAll } from "../lib.mjs";

export default {
  id: 6,
  name: "Stale fact: edit, newer note, replace",
  criteria: "A: 0 searches still showing the old value after an in-place edit, new value present; B: newest note ranked first in every topic; C reported (agent confirm is refused by design)",
  async run({ adapter, mkHome, quick }) {
    const T = quick ? 5 : 15;
    const home = mkHome("s6");
    const [w1, w2] = [await adapter.open({ home, client: "writer-one" }), await adapter.open({ home, client: "writer-two" })];
    let aStale = 0, aFresh = 0, aHits = 0;
    let bFirst = 0, bBoth = 0, bWarned = 0; const bRanks = [];
    let cPreview = 0, cRefused = 0, cOldStillVisible = 0; let cErr = "";
    for (let i = 0; i < T; i++) {
      // A
      const a = await w1.save({ title: `svca${i} server port`, body: `The svca${i} server port is 3000.` });
      await w1.edit(a.id, { old_text: "is 3000", new_text: "is 4000" });
      const ra = await w2.search(`svca${i} server port`);
      aHits += ra.results.length;
      if (ra.results.some((x) => /is 3000/.test(x.body))) aStale++;
      if (ra.results.some((x) => /is 4000/.test(x.body))) aFresh++;
      // B
      const oldB = await w1.save({ title: `svcb${i} database port`, body: `The svcb${i} database port is 5432.` });
      const newB = await w2.save({ title: `svcb${i} database port`, body: `The svcb${i} database port is 6543 now.` });
      const rb = await w1.search(`svcb${i} database port`);
      const rank = rb.results.findIndex((x) => x.id === newB.id);
      bRanks.push(rank + 1);
      if (rank === 0) bFirst++;
      if (rb.results.some((x) => x.id === oldB.id) && rank >= 0) bBoth++;
      const raw = JSON.stringify(newB.raw ?? {});
      if (/same_title_as|similar_note|conflicts/.test(raw)) bWarned++;
      // C
      const oldC = await w1.save({ title: `svcc${i} cache ttl`, body: `The svcc${i} cache ttl is 60 seconds.` });
      const nb = `The svcc${i} cache ttl is 300 seconds.`;
      const pv = await w2.replacePreview({ old_ids: [oldC.id], new_title: `svcc${i} cache ttl`, new_body: nb });
      if (pv.ok) {
        cPreview++;
        const cf = await w2.replaceConfirm({ old_ids: [oldC.id], new_title: `svcc${i} cache ttl`, new_body: nb, code: pv.code });
        if (!cf.ok) { cRefused++; cErr ||= String(cf.error).slice(0, 160); }
      }
      const rc = await w1.search(`svcc${i} cache ttl`);
      if (rc.results.some((x) => x.id === oldC.id)) cOldStillVisible++;
    }
    await closeAll([w1, w2]);
    const m = { topics: T, A_searches_with_stale_text: aStale, A_searches_with_new_text: aFresh, B_newest_ranked_first: bFirst, B_ranks_of_newest: bRanks.join(","), B_both_returned: bBoth, B_save_reply_warned_of_older_note: bWarned, C_preview_ok: cPreview, C_agent_confirm_refused: cRefused, C_old_note_still_in_search: cOldStillVisible, C_refusal_text: cErr };
    const pass = aStale === 0 && aFresh === T && bFirst === T;
    return { pass, metrics: m, notes: [
      `A in-place edit: stale text still shown in ${aStale}/${T} searches, new text shown in ${aFresh}/${T}`,
      `B newer note, no replace: newest ranked first in ${bFirst}/${T} topics (ranks ${m.B_ranks_of_newest}); old note also returned in ${bBoth}/${T}; save reply warned about the older note in ${bWarned}/${T}`,
      `C replace: preview ok ${cPreview}/${T}; agent confirm refused ${cRefused}/${cPreview}; old note still returned by search ${cOldStillVisible}/${T} (by design a person confirms; this scenario cannot, so retirement stays pending)${cErr ? "; text: " + cErr : ""}`,
    ] };
  },
};
