// node bench/multi-agent/run.mjs [--only 1,3] [--quick] [--keep]
// Multi-agent / multi-chat memory benchmark. No LLM, no network. Needs `npm run build` first.
// Each scenario: { id, name, criteria, run(ctx) -> { pass, metrics, notes[] } }. Results: bench/multi-agent/results/latest.json
import { readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { cpus, platform, release } from "node:os";
import { monomem } from "./adapter.mjs";
import { mkHome, cleanHomes } from "./lib.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(f);
const only = argv.includes("--only") ? argv[argv.indexOf("--only") + 1].split(",").map(Number) : null;
const quick = flag("--quick");

const why = monomem.available();
if (why) { console.error(why); process.exit(2); }

const files = readdirSync(join(HERE, "scenarios")).filter((f) => /^s\d+-.*\.mjs$/.test(f)).sort();
const results = [];
for (const f of files) {
  const sc = (await import(pathToFileURL(join(HERE, "scenarios", f)).href)).default;
  if (only && !only.includes(sc.id)) continue;
  const t = performance.now();
  let out;
  try { out = await sc.run({ adapter: monomem, mkHome, quick }); }
  catch (e) { out = { pass: false, metrics: {}, notes: ["scenario crashed: " + (e?.stack ?? e)] }; }
  const res = { id: sc.id, name: sc.name, criteria: sc.criteria, ...out, seconds: Math.round((performance.now() - t) / 100) / 10 };
  results.push(res);
  console.log(`\n[${res.pass ? "PASS" : "FAIL"}] ${sc.id}. ${sc.name} (${res.seconds}s)\n  criteria: ${sc.criteria}`);
  console.log("  metrics: " + JSON.stringify(res.metrics));
  for (const n of res.notes ?? []) console.log("  - " + n);
}
const summary = {
  sut: monomem.name, node: process.version, os: `${platform()} ${release()}`, cpus: cpus().length, cpuModel: cpus()[0]?.model,
  quick, at: new Date().toISOString(), results,
};
mkdirSync(join(HERE, "results"), { recursive: true });
writeFileSync(join(HERE, "results", quick ? "latest-quick.json" : "latest.json"), JSON.stringify(summary, null, 2) + "\n");
console.log(`\n${results.filter((r) => r.pass).length}/${results.length} scenarios passed`);
if (!flag("--keep")) cleanHomes();
process.exit(results.every((r) => r.pass) ? 0 : 1);
