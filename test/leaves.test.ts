// `monomem leaves`: the self-test that shows nothing leaves your computer by default. The probe records (and blocks) every
// attempt to reach an address outside this computer; the test checks the probe catches a deliberate attempt, lets loopback through,
// and that the real MCP server and CLI paths make none.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { PROJECT_ROOT } from "../src/config.js";
import { isLoopbackHost, runLeaves, renderLeaves } from "../src/leaves.js";

const PROBE = pathToFileURL(join(PROJECT_ROOT, "dist", "src", "leaves-probe.js")).href;

test("isLoopbackHost: this computer only", () => {
  for (const h of ["127.0.0.1", "localhost", "::1", "127.5.5.5", "[::1]", "::ffff:127.0.0.1"]) assert.equal(isLoopbackHost(h), true, h);
  for (const h of ["example.com", "93.184.216.34", "10.0.0.5", "192.168.1.9", "0.0.0.0", "", "127.0.0.1.evil.com"]) assert.equal(isLoopbackHost(h), false, h);
});

test("the probe records and blocks a deliberate outside attempt (socket, fetch, dns, udp) and lets loopback through", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mm-leaves-"));
  const log = join(dir, "log.jsonl");
  const srv = createServer((s) => s.end("hi"));
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const script = join(dir, "t.mjs");
  writeFileSync(script, `
import net from "node:net"; import dns from "node:dns"; import dgram from "node:dgram";
const tryit = (f) => new Promise((r) => { try { Promise.resolve(f()).then(() => r("ok"), () => r("blocked")); } catch { r("blocked"); } });
const out = {};
out.local = await tryit(() => new Promise((res, rej) => { const s = net.connect(${port}, "127.0.0.1"); s.on("connect", () => { s.destroy(); res(); }); s.on("error", rej); }));
out.sock = await tryit(() => new Promise((res, rej) => { const s = net.connect(80, "93.184.216.34"); s.on("connect", res); s.on("error", rej); }));
out.fetch = await tryit(() => fetch("http://example.com/"));
out.dns = await tryit(() => new Promise((res, rej) => dns.lookup("example.com", (e) => (e ? rej(e) : res()))));
out.udp = await tryit(() => new Promise((res, rej) => { const u = dgram.createSocket("udp4"); u.send("x", 53, "8.8.8.8", (e) => (e ? rej(e) : res())); }));
console.log(JSON.stringify(out));
`);
  const r = spawnSync(process.execPath, ["--import", PROBE, script], { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, MONOMEM_LEAVES_LOG: log } as NodeJS.ProcessEnv, timeout: 20000 });
  srv.close();
  assert.equal(r.status, 0, r.stderr);
  const res = JSON.parse(r.stdout.trim().split("\n").pop()!);
  assert.equal(res.local, "ok", "loopback is allowed");
  for (const k of ["sock", "fetch", "dns", "udp"]) assert.equal(res[k], "blocked", `${k} is blocked`);
  const seen = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const kinds = new Set(seen.map((s) => s.kind));
  for (const k of ["socket", "fetch", "dns", "udp"]) assert.ok(kinds.has(k), `${k} was recorded: ${[...kinds].join(",")}`);
  assert.ok(!seen.some((s) => s.target.includes("127.0.0.1")), "loopback is not recorded");
  rmSync(dir, { recursive: true, force: true });
});

test("runLeaves: the real MCP server and CLI paths make no outside connection, and the canary shows the probe is on", async () => {
  const r = await runLeaves();
  assert.equal(r.canaryCaught, true, "a deliberate attempt was caught, so the probe works");
  assert.deepEqual(r.outbound, [], JSON.stringify(r.outbound));
  assert.ok(r.paths.length >= 5, "several paths ran");
  assert.ok(r.paths.every((p) => p.ok), r.paths.filter((p) => !p.ok).map((p) => `${p.name}: ${p.detail}`).join("; "));
  assert.ok(r.paths.some((p) => p.name.startsWith("MCP")));
  const text = renderLeaves(r).join("\n");
  assert.match(text, /PASS/);
  assert.match(text, /Not covered/);
  assert.match(text, /temporary/i);
});

test("monomem leaves prints the proof and exits 0", () => {
  const home = mkdtempSync(join(tmpdir(), "mm-leaves-cli-"));
  const r = spawnSync(process.execPath, [join(PROJECT_ROOT, "dist", "src", "cli.js"), "leaves"], { encoding: "utf8", timeout: 120000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NO_COLOR: "1", MONOMEM_HOME: home, ONEMEMORY_HOME: home, MONOMEM_AUDIT_LOG: join(home, "audit.log") } as NodeJS.ProcessEnv });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /PASS/);
  assert.match(r.stdout, /outside this computer/);
  rmSync(home, { recursive: true, force: true });
});
