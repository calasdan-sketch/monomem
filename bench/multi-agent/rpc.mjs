// Minimal JSON-RPC 2.0 stdio client for an MCP server. No SDK.
// The child environment is a small fixed object (never copied or enumerated from the parent).
import { spawn } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname } from "node:path";

/** Fixed child environment: PATH (node's own folder), HOME/USERPROFILE, TEMP, SystemRoot, plus the Monomem settings given. */
export function childEnv({ home, audit, client, nodeOptions }) {
  return {
    PATH: dirname(process.execPath),
    HOME: homedir(),
    USERPROFILE: homedir(),
    TEMP: tmpdir(),
    SystemRoot: "C:\\Windows",
    MONOMEM_HOME: home,
    MONOMEM_AUDIT_LOG: audit,
    ...(client ? { MONOMEM_CLIENT: client } : {}),
    ...(nodeOptions ? { NODE_OPTIONS: nodeOptions } : {}),
  };
}

export class Rpc {
  constructor(script, env, opts = {}) {
    this.p = spawn(process.execPath, [script], { env, stdio: ["pipe", "pipe", "pipe"], cwd: opts.cwd });
    this.id = 0; this.pending = new Map(); this.buf = ""; this.err = ""; this.exited = false;
    this.p.stdout.on("data", (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, i).trim(); this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        const w = m.id !== undefined && this.pending.get(m.id);
        if (w) { this.pending.delete(m.id); m.error ? w.rej(Object.assign(new Error(m.error.message), { rpc: m.error })) : w.res(m.result); }
        else if (m.method && m.id !== undefined) this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: {} }) + "\n"); // server->client request (roots): empty answer
      }
    });
    this.p.stderr.on("data", (d) => { this.err += d; });
    this.p.stdin.on("error", () => {}); // writing to a killed server: the exit handler rejects pending calls
    this.p.on("exit", () => { this.exited = true; for (const w of this.pending.values()) w.rej(new Error("server exited")); this.pending.clear(); });
  }
  req(method, params, timeoutMs = 60000) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error(`timeout ${method}`)); }, timeoutMs);
      this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  async init(name = "bench") {
    const r = await this.req("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name, version: "1" } });
    this.p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    return r;
  }
  /** Call a tool; returns { ok, data (parsed JSON text when possible), text, ms }. */
  async tool(name, args = {}) {
    const t = performance.now();
    const r = await this.req("tools/call", { name, arguments: args });
    const ms = performance.now() - t;
    const text = (r.content ?? []).map((c) => c.text ?? "").join("");
    const data = extractJson(text);
    return { ok: !r.isError, data, text, ms };
  }
  kill() { try { this.p.kill("SIGKILL"); } catch {} }
  close() { return new Promise((r) => { if (this.exited) return r(); this.p.on("exit", () => r()); try { this.p.stdin.end(); } catch {} setTimeout(() => { this.kill(); r(); }, 5000); }); }
}

/** Replies carry a plain-text notice before the JSON object: find the first balanced {...} and parse it. */
export function extractJson(text) {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) { try { return JSON.parse(text.slice(start, i + 1)); } catch { return undefined; } }
  }
  return undefined;
}
