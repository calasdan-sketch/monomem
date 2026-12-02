// MONOMEM_HOME=<dir> MONOMEM_AUDIT_LOG=<dir>/a.log node fallback.mjs <root> <homeDir> [reps]
// Keyword-mode search with 5-word natural-language queries: strict AND misses, so the any-keyword fallback and rarityCoverage run.
import { join } from "node:path";
const root = process.argv[2], d = process.argv[3], REPS = +(process.argv[4] ?? 5);
const { Store } = await import(`file:///${root}/dist/src/store.js`);
const ss = await import(`file:///${root}/dist/src/search-service.js`);
const store = new Store(join(d, "state.db"));
const notes = store.list({ limit: 300 }).notes;
const words = (n) => `${n.title} ${n.body}`.split(/\s+/);
let s = 11; const rnd = () => (s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
const qs = Array.from({ length: 40 }, () => { const n = notes[Math.floor(rnd() * notes.length)]; const w = words(n); return Array.from({ length: 5 }, () => w[Math.floor(rnd() * w.length)]).join(" "); });
const med = (x) => [...x].sort((a, b) => a - b)[x.length >> 1];
for (let i = 0; i < 10; i++) ss.runSearch(store, qs[i], { mode: "keyword", limit: 10 });
const meds = [];
for (let k = 0; k < REPS; k++) { const a = []; for (let i = 0; i < 40; i++) { const t = performance.now(); ss.runSearch(store, qs[i], { mode: "keyword", limit: 10 }); a.push(performance.now() - t); } meds.push(med(a)); }
console.log(JSON.stringify({ d, median_ms: +med(meds).toFixed(2), reps: meds.map((x) => +x.toFixed(2)) }));
store.close();
