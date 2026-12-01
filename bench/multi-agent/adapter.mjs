// Adapter interface for the multi-agent memory benchmark.
//
// Every system under test (SUT) is wrapped in an adapter with this shape, so the same scenarios can run against another
// memory tool later. Only the Monomem adapter exists here. No other tool is installed or run by this harness.
//
//   adapter.name                                  string
//   adapter.available()                           -> string | null     (null = ready, else the reason it cannot run)
//   adapter.open({ home, client, cwd? })          -> Session           (one writer/chat = one process, sharing the store at `home`)
//   adapter.inspect(home)                         -> { integrity, notes: [{id,title,body,namespace,rev,superseded_by}] }
//                                                    read-only look at the store file, used only to verify results
//
//   Session methods (all async, none throw on a refusal; they return { ok, ... }):
//     save({title, body, namespace?, tags?, facts?})        -> { ok, id, rev, error?, raw }
//     edit(id, {append?, old_text?, new_text?, if_rev?})    -> { ok, rev, stale, error?, raw }
//     read(id)                                              -> { ok, note }
//     search(query, {namespace?, limit?, mode?})            -> { ok, results: [{id,title,body,rev,...}], ms }
//     catchUp({action?, namespace?, since?})                -> { ok, data, text }
//     replacePreview({old_ids, new_title, new_body})        -> { ok, code?, error? }
//     replaceConfirm({old_ids, new_title, new_body, code})  -> { ok, error? }
//     close()  -> clean shutdown        kill() -> SIGKILL, no cleanup
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { Rpc, childEnv } from "./rpc.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const SERVER = join(HERE, "..", "..", "dist", "src", "mcp-stdio.js");

class MonomemSession {
  constructor(rpc) { this.rpc = rpc; }
  static async open({ home, client, cwd }) {
    const rpc = new Rpc(SERVER, childEnv({ home, audit: join(home, "audit.log"), client }), { cwd });
    await rpc.init(client || "bench");
    return new MonomemSession(rpc);
  }
  async save({ title, body, namespace, tags, facts }) {
    const r = await this.rpc.tool("memory_save", { title, body, ...(namespace ? { namespace } : {}), ...(tags ? { tags } : {}), ...(facts ? { facts } : {}) });
    const n = r.data?.note;
    return { ok: r.ok && !!n, id: n?.id, rev: n?.rev, error: r.data?.error, ms: r.ms, raw: r.data };
  }
  async edit(id, args) {
    const r = await this.rpc.tool("memory_save", { id, ...args });
    return { ok: r.ok && !!r.data?.note, rev: r.data?.note?.rev, stale: !!r.data?.stale, error: r.data?.error, ms: r.ms, raw: r.data };
  }
  async read(id) {
    const r = await this.rpc.tool("memory_read", { id });
    return { ok: r.ok && !!r.data?.note, note: r.data?.note, ms: r.ms };
  }
  async search(query, { namespace, limit, mode } = {}) {
    const r = await this.rpc.tool("memory_search", { query, ...(namespace ? { namespace } : {}), ...(limit ? { limit } : {}), ...(mode ? { mode } : {}) });
    return { ok: r.ok && Array.isArray(r.data?.results), results: r.data?.results ?? [], ms: r.ms, error: r.data?.error };
  }
  async catchUp({ action, namespace, since } = {}) {
    const r = await this.rpc.tool("memory_catch_up", { ...(action ? { action } : {}), ...(namespace ? { namespace } : {}), ...(since ? { since } : {}) });
    return { ok: r.ok, data: r.data, text: r.text, ms: r.ms };
  }
  async replacePreview({ old_ids, new_title, new_body }) {
    const r = await this.rpc.tool("memory_replace", { action: "preview", old_ids, new_title, new_body });
    return { ok: r.ok && !!r.data?.token, code: r.data?.token, error: r.data?.error, raw: r.data };
  }
  async replaceConfirm({ old_ids, new_title, new_body, code }) {
    const r = await this.rpc.tool("memory_replace", { action: "confirm", old_ids, new_title, new_body, token: code });
    return { ok: r.ok && !r.data?.error, error: r.data?.error, raw: r.data };
  }
  close() { return this.rpc.close(); }
  kill() { this.rpc.kill(); return new Promise((r) => (this.rpc.exited ? r() : this.rpc.p.on("exit", () => r()))); }
  get exited() { return this.rpc.exited; }
}

export const monomem = {
  name: "monomem",
  available() { return existsSync(SERVER) ? null : `build first: npm run build (missing ${SERVER})`; },
  open: (o) => MonomemSession.open(o),
  inspect(home) {
    const db = new DatabaseSync(join(home, "state.db"), { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 8000");
      const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check;
      const notes = db.prepare("SELECT id, namespace, title, body, rev, superseded_by FROM notes").all().map((r) => ({ ...r }));
      return { integrity, notes };
    } finally { db.close(); }
  },
};
