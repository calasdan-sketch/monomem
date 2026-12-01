// Speed: throwaway stores (bench, attack replay) skip the per-key-file icacls call; real stores never do.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { restrictFile, setSkipFileAcl } from "../src/private-dir.js";
import { MonomemAdapter } from "../src/bench/monomem-adapter.js";

const win = { platform: "win32" as const, env: { USERNAME: "tester", USERDOMAIN: "PC" } as NodeJS.ProcessEnv };

test("restrictFile makes no icacls call while the throwaway switch is on, and again after it is off", () => {
  const calls: string[][] = [];
  const run = (a: string[]): void => void calls.push(a);
  setSkipFileAcl(true);
  try { restrictFile("C:\d\.token", { ...win, run }); } finally { setSkipFileAcl(false); }
  assert.equal(calls.length, 0);
  restrictFile("C:\d\.token", { ...win, run });
  assert.ok(calls.length > 0);
});

test("the bench adapter turns the switch off again when it closes", async () => {
  const a = new MonomemAdapter();
  const calls: string[][] = [];
  await a.open({ actors: {}, grants: {} });
  await a.close();
  restrictFile("C:\d\.token", { ...win, run: (x) => void calls.push(x) });
  assert.ok(calls.length > 0);
});
