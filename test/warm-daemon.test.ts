// The opt-in warm daemon (src/warm/, docs/warm-daemon.md): the second launch goes through it, every connection keeps its own
// writer marker, a wrong token gets nothing, a launcher with other settings is served by itself, and it exits when idle.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { connect } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DIST_SRC = join(dirname(dirname(fileURLToPath(import.meta.url))), "src");
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function envFor(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", HOME: home, USERPROFILE: home, TEMP: home, TMP: home, MONOMEM_HOME: home, MONOMEM_AUDIT_LOG: join(home, "a.log"), MONOMEM_WARM_IDLE_MS: "3000", MONOMEM_TOOLS: "legacy-1.5,all", ...extra };
}

/** One launch of the bin with --warm: initialize as `name`, save a note, return who the note says wrote it. */
function launch(env: Record<string, string>, name: string): Promise<{ writer: string; p: ChildProcess }> {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [join(DIST_SRC, "mcp-bin.js"), "--warm"], { env, stdio: ["pipe", "pipe", "ignore"] });
    const send = (m: object): boolean => p.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
    let buf = "";
    const timer = setTimeout(() => (p.kill(), reject(new Error("no reply in 20 s"))), 20_000);
    p.stdout!.on("data", (c: Buffer) => {
      buf += c.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, i)) as { id?: number; result?: { content?: Array<{ text: string }> } };
        buf = buf.slice(i + 1);
        if (m.id === 1) {
          send({ method: "notifications/initialized" });
          send({ id: 2, method: "tools/call", params: { name: "memory_save", arguments: { title: `from ${name}`, body: `body of ${name}` } } });
        } else if (m.id === 2) {
          clearTimeout(timer);
          resolve({ writer: /"written_by":"([^"]*)"/.exec(m.result?.content?.[0]?.text ?? "")?.[1] ?? "", p });
        }
      }
    });
    send({ id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name, version: "1" } } });
  });
}

test("warm daemon: second launch goes through it, identities stay per connection, token is needed, idle exit", async () => {
  const home = mkdtempSync(join(tmpdir(), "mm-warm-"));
  const env = envFor(home);
  const warmFile = join(home, "warm.json");
  const live: ChildProcess[] = [];
  try {
    // First launch: served by itself (never slower than without --warm) and starts the daemon.
    const first = await launch(env, "app-a");
    live.push(first.p);
    assert.equal(first.writer, "stdio:app-a");
    for (let i = 0; i < 100 && !existsSync(warmFile); i++) await sleep(100);
    assert.ok(existsSync(warmFile), "daemon wrote warm.json");
    const info = JSON.parse(readFileSync(warmFile, "utf8")) as { port: number; token: string; pid: number };
    if (process.platform !== "win32") assert.equal(statSync(warmFile).mode & 0o777, 0o600);

    // Two more at once, both through the daemon: each keeps its own writer marker.
    const [b, c] = await Promise.all([launch(env, "app-b"), launch(env, "app-c")]);
    live.push(b.p, c.p);
    assert.equal(b.writer, "stdio:app-b");
    assert.equal(c.writer, "stdio:app-c");

    // A wrong token gets no answer and the connection is closed; the daemon listens on loopback only.
    const bad = await new Promise<string>((res) => {
      const s = connect({ host: "127.0.0.1", port: info.port }, () => s.write(JSON.stringify({ t: "x".repeat(64), cwd: home, fp: "x" }) + "\n"));
      let got = "";
      s.on("data", (d) => (got += d));
      s.on("close", () => res(got));
      s.on("error", () => res(got));
    });
    assert.equal(bad, "");

    // Different process-wide settings: refused by the daemon, so that launch serves itself and still works.
    const other = await launch(envFor(home, { MONOMEM_REPLACE_CONFIRM: "person" }), "app-d");
    live.push(other.p);
    assert.equal(other.writer, "stdio:app-d");

    for (const p of live) p.kill();
    for (let i = 0; i < 150 && existsSync(warmFile); i++) await sleep(100);
    assert.ok(!existsSync(warmFile), "idle daemon removed warm.json and exited");
    const alive = (): boolean => {
      try {
        return process.kill(info.pid, 0);
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(); i++) await sleep(100);
    assert.ok(!alive(), "daemon process is gone");
  } finally {
    for (const p of live) p.kill();
    try {
      process.kill(JSON.parse(readFileSync(warmFile, "utf8")).pid);
    } catch {
      /* none left */
    }
    await sleep(300);
    rmSync(home, { recursive: true, force: true });
  }
});

test("monomem-mcp bin picks the one-file build when it exists", () => {
  const src = readFileSync(join(DIST_SRC, "mcp-bin.js"), "utf8");
  assert.match(src, /mcp-stdio\.bundle\.js/);
  assert.ok(existsSync(join(DIST_SRC, "mcp-stdio.bundle.js")));
});
