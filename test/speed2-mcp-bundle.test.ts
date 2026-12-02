// Speed round 2: `npm run build` also writes dist/src/mcp-stdio.bundle.js (one file), and `monomem mcp` starts it.
// It must answer the same handshake and list the same tools as the plain tsc output.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = dirname(dirname(fileURLToPath(import.meta.url))); // dist/test -> dist
const DIST_SRC = join(SRC, "src");

function toolNames(entry: string, args: string[]): Promise<string[]> {
  const home = mkdtempSync(join(tmpdir(), "mm-bundle-"));
  // A small fixed environment: nothing is copied from the parent.
  const env = { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, TEMP: home, TMP: home, MONOMEM_HOME: home, MONOMEM_AUDIT_LOG: join(home, "a.log") };
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [entry, ...args], { env, stdio: ["pipe", "pipe", "ignore"] });
    let buf = "";
    const done = (v: string[] | Error): void => {
      p.kill();
      try {
        rmSync(home, { recursive: true, force: true });
      } catch {
        /* a temp folder left behind is harmless */
      }
      v instanceof Error ? reject(v) : resolve(v);
    };
    const timer = setTimeout(() => done(new Error("no tools/list reply in 20 s")), 20_000);
    p.stdout.on("data", (c: Buffer) => {
      buf += c.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const m = JSON.parse(buf.slice(0, i)) as { id?: number; result?: { tools?: Array<{ name: string }> } };
        buf = buf.slice(i + 1);
        if (m.id === 1) {
          p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
        } else if (m.id === 2) {
          clearTimeout(timer);
          done((m.result?.tools ?? []).map((t) => t.name).sort());
        }
      }
    });
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } } }) + "\n");
  });
}

test("the build writes the one-file MCP server and it lists the same tools as the tsc output", async () => {
  const bundle = join(DIST_SRC, "mcp-stdio.bundle.js");
  assert.ok(existsSync(bundle), "dist/src/mcp-stdio.bundle.js missing: npm run build must write it");
  const plain = await toolNames(join(DIST_SRC, "mcp-stdio.js"), []);
  const bundled = await toolNames(bundle, []);
  assert.ok(plain.length > 5);
  assert.deepEqual(bundled, plain);
});

test("`monomem mcp` (cli.js) answers the handshake and lists the same tools", async () => {
  const plain = await toolNames(join(DIST_SRC, "mcp-stdio.js"), []);
  assert.deepEqual(await toolNames(join(DIST_SRC, "cli.js"), ["mcp"]), plain);
});
