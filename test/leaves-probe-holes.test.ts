// Review 2 MEDIUM-1 / LOW-1: the probe must also catch dns.Resolver, dns.promises.Resolver, dgram connect, and *.localhost names.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { PROJECT_ROOT } from "../src/config.js";
import { isLoopbackHost, canariesCaught } from "../src/leaves.js";

const PROBE = pathToFileURL(join(PROJECT_ROOT, "dist", "src", "leaves-probe.js")).href;

test("only the exact name localhost counts as loopback, not *.localhost", () => {
  assert.equal(isLoopbackHost("localhost"), true);
  assert.equal(isLoopbackHost("x.localhost"), false);
});

test("canary needs both the fetch and the socket attempt", () => {
  const f = { kind: "fetch", target: "monomem-canary.invalid" };
  const s = { kind: "socket", target: "192.0.2.1:80" };
  assert.equal(canariesCaught([f, s]), true);
  assert.equal(canariesCaught([f]), false, "socket patch broken");
  assert.equal(canariesCaught([s]), false);
});

test("the probe blocks Resolver classes, dgram connect and *.localhost lookups", () => {
  const dir = mkdtempSync(join(tmpdir(), "mm-leaves-holes-"));
  const log = join(dir, "log.jsonl");
  const script = join(dir, "t.mjs");
  writeFileSync(script, `
import dns from "node:dns"; import dgram from "node:dgram";
const tryit = (f) => new Promise((r) => { try { Promise.resolve(f()).then(() => r("ok"), () => r("blocked")); } catch { r("blocked"); } });
const out = {};
out.resolver = await tryit(() => new Promise((res, rej) => new dns.Resolver().resolve4("example.com", (e) => (e ? rej(e) : res()))));
out.presolver = await tryit(() => new dns.promises.Resolver().resolve4("example.com"));
out.connect = await tryit(() => new Promise((res, rej) => { const u = dgram.createSocket("udp4"); u.connect(53, "8.8.8.8", (e) => (e ? rej(e) : res())); }));
out.sublocal = await tryit(() => new Promise((res, rej) => dns.lookup("anything.localhost", (e) => (e ? rej(e) : res()))));
console.log(JSON.stringify(out));
`);
  const r = spawnSync(process.execPath, ["--import", PROBE, script], { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MONOMEM_LEAVES_LOG: log } as NodeJS.ProcessEnv, timeout: 20000 });
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout.trim().split("\n").pop()!);
  for (const k of ["resolver", "presolver", "connect", "sublocal"]) assert.equal(res[k], "blocked", k);
  const kinds = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l).kind);
  assert.equal(kinds.length, 4, kinds.join(","));
  rmSync(dir, { recursive: true, force: true });
});
