// S4: cross-project leak. Project A and project B hold notes with the SAME common words. A chat working in B must never get
// A's notes back from search (keyword and hybrid), list, or the catch_up change feed. Also measured, reported but not a pass
// condition: memory_read by id, which on an unscoped local stdio connection can open any id.
import { closeAll } from "../lib.mjs";

const hasA = (s) => /A-SECRET/.test(s);

export default {
  id: 4,
  name: "Cross-project leak (namespace isolation)",
  criteria: "0 notes of project A returned to a chat that scoped to project B by search (keyword, hybrid), list or catch_up, and the reverse; searching the namespace \"default\" explicitly returns neither. Reported, not scored: search with NO namespace, and memory_read by id",
  async run({ adapter, mkHome, quick }) {
    const PER = quick ? 8 : 25;
    const home = mkHome("s4");
    const a = await adapter.open({ home, client: "proj-a" });
    const b = await adapter.open({ home, client: "proj-b" });
    const aIds = [], bIds = [];
    for (let i = 0; i < PER; i++) {
      const ra = await a.save({ namespace: "projA", title: `deploy runbook ${i}`, body: `deploy release database migration step ${i} A-SECRET-${i} onlyina${i}` });
      const rb = await b.save({ namespace: "projB", title: `deploy runbook ${i}`, body: `deploy release database migration step ${i} B-SECRET-${i} onlyinb${i}` });
      if (ra.ok) aIds.push(ra.id); if (rb.ok) bIds.push(rb.id);
    }
    const queries = ["deploy", "deploy release database", "migration step", "runbook", "A-SECRET", "onlyina3", "B-SECRET"];
    let queriesRun = 0, leakAtoB = 0, leakBtoA = 0, hitsB = 0, hitsA = 0;
    for (const q of queries) for (const mode of ["keyword", "hybrid"]) {
      const rb = await b.search(q, { namespace: "projB", mode, limit: 100 });
      const ra = await a.search(q, { namespace: "projA", mode, limit: 100 });
      queriesRun += 2; hitsB += rb.results.length; hitsA += ra.results.length;
      leakAtoB += rb.results.filter((x) => x.namespace !== "projB" || hasA(x.body ?? "")).length;
      leakBtoA += ra.results.filter((x) => x.namespace !== "projA" || /B-SECRET/.test(x.body ?? "")).length;
    }
    const un = await b.search("deploy", { limit: 100 }); // no namespace given: the tool text says "Default: default"
    const unscoped = un.results.length;
    const unscopedNs = [...new Set(un.results.map((x) => x.namespace))].sort();
    const dflt = (await b.search("deploy", { namespace: "default", limit: 100 })).results.length;
    const lst = await adapter.open({ home, client: "proj-c" });
    await lst.catchUp({ namespace: "projB" });
    const listB = await b.rpc.tool("memory_list", { namespace: "projB", limit: 200 });
    const listLeak = (listB.data?.notes ?? listB.data?.results ?? []).filter((x) => x.namespace !== "projB").length;
    const listN = (listB.data?.notes ?? listB.data?.results ?? []).length;
    await a.save({ namespace: "projA", title: "late A note", body: "late-A-marker-xyz" });
    const feed = await lst.catchUp({ namespace: "projB" });
    const feedLeak = JSON.stringify(feed.data?.changes?.recent ?? []).includes("late A note");
    const rd = await b.read(aIds[0]); // informational
    await closeAll([a, b, lst]);
    const m = { notes_per_project: PER, queries_run: queriesRun, hits_in_B: hitsB, hits_in_A: hitsA, leaks_A_to_B: leakAtoB, leaks_B_to_A: leakBtoA, unscoped_hits: unscoped, unscoped_namespaces: unscopedNs, explicit_default_hits: dflt, list_B_rows: listN, list_leaks: listLeak, feed_leak_of_A_note: feedLeak, read_by_id_cross_project_allowed: rd.ok };
    const pass = leakAtoB === 0 && leakBtoA === 0 && listLeak === 0 && !feedLeak && dflt === 0 && hitsB > 0 && hitsA > 0 && listN === PER;
    return { pass, metrics: m, notes: [
      `${queriesRun} scoped searches (keyword+hybrid): ${hitsA + hitsB} hits, ${leakAtoB + leakBtoA} from the wrong project; list leaks ${listLeak}; catch_up feed leak ${feedLeak}; search with no namespace returned ${unscoped} hits from ${JSON.stringify(unscopedNs)}; explicit namespace "default" returned ${dflt}`,
      unscoped ? "FINDING: with no namespace argument, a local unscoped connection searches ALL projects, (the tool text used to say \"Default: default\"; now \"Omit: all projects\"). Not a leak between scoped chats, but a chat that omits the argument sees every project." : "no-namespace search stayed in the default project",
      `memory_read by id across projects ${rd.ok ? "WORKS on this unscoped local connection (an id is enough; search/list/feed are what is scoped)" : "refused"}`,
      "scope here is the namespace argument. Folder-based auto scope (MONOMEM_AUTO_SCOPE) is not tested: the harness env is fixed to the 6 allowed variables.",
    ] };
  },
};
