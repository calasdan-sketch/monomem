// Speed: `monomem check` hygiene uses cached vector norms and scans only the newest notes.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { Store } from "../src/store.js";
import { qualityReport } from "../src/quality.js";
import { cosineOfFreq, cosineOfFreqNormed, freqNormSq } from "../src/text-sim.js";

test("cosineOfFreqNormed gives the same score as cosineOfFreq on 200 random pairs, including empty maps", () => {
  const words = ["a", "b", "c", "d", "e", "f", "g", "h"];
  let seed = 7;
  const rnd = (): number => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const mk = (): Map<string, number> => new Map(words.filter(() => rnd() < 0.4).map((w) => [w, 1 + Math.floor(rnd() * 4)] as [string, number]));
  for (let i = 0; i < 200; i++) {
    const a = mk(), b = mk();
    assert.equal(cosineOfFreqNormed(a, freqNormSq(a), b, freqNormSq(b)), cosineOfFreq(a, b));
  }
});

test("qualityReport with a newest limit ignores older notes", async () => {
  const s = new Store(":memory:");
  const body = "we deploy every friday afternoon after the tests pass";
  s.create({ title: "Deploy on fridays", body });
  s.create({ title: "Deploy on fridays again", body });
  s.create({ title: "Something else", body: "an unrelated note about lunch" });
  assert.ok((await qualityReport(s, undefined, ["duplicate"])).counts.duplicate >= 1);
  assert.equal((await qualityReport(s, undefined, ["duplicate"], 1)).counts.duplicate, 0);
  s.close();
});
