// node coldmcp.mjs <root> [reps] [tmpBase] -- spawn mcp-stdio, time to initialize + tools/list reply. Env passed explicitly (fixed keys only).
import { mkdtempSync, rmSync } from "node:fs"; import { join } from "node:path"; import { spawn } from "node:child_process";
const root = process.argv[2], REPS = +(process.argv[3] ?? 7), base = process.argv[4] ?? process.env.TEMP;
const one = (d) => new Promise((resolve, reject) => {
  const env = { PATH: process.env.PATH, USERPROFILE: process.env.USERPROFILE, HOME: process.env.USERPROFILE, TEMP: base, MONOMEM_HOME: d, MONOMEM_AUDIT_LOG: join(d, "a.log") };
  const t = performance.now();
  const p = spawn("node", [`${root}/dist/src/${process.env.ENTRY ?? "mcp-stdio.js"}`, ...(process.env.ARGS ? [process.env.ARGS] : [])], { env, stdio: ["pipe", "pipe", "ignore"] });
  let buf = "", t1 = 0;
  p.stdout.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (!l.trim()) continue; const m = JSON.parse(l);
    if (m.id === 1) { t1 = performance.now() - t; p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n"); }
    if (m.id === 2) { const t2 = performance.now() - t; p.stdin.end(); p.on("exit", () => resolve([t1, t2])); } } });
  p.on("error", reject);
  p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "cold", version: "0" } } }) + "\n");
});
const a = [], b = [];
for (let i = 0; i < REPS; i++) { const d = mkdtempSync(join(base, "mm-cold-")); const [x, y] = await one(d); a.push(x); b.push(y); await new Promise((r) => setTimeout(r, 300)); try { rmSync(d, { recursive: true, force: true }); } catch {} }
const med = (v) => [...v].sort((x, y) => x - y)[v.length >> 1].toFixed(0);
console.log(JSON.stringify({ initMs: +med(a), listMs: +med(b), all: a.map((x) => +x.toFixed(0)) }));
