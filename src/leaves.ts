// `monomem leaves`: what leaves your machine? A self-test that runs the MCP server and the everyday CLI commands against a
// temporary empty store with a probe (leaves-probe.ts) watching every network attempt, and says plainly what it saw.
// The probe also BLOCKS anything outside this computer, so the test cannot itself send anything out.
// A canary first proves the probe works: a deliberate fetch is run and must be caught, or the result is "could not check".
// Your own data folder is not read or changed. Your MONOMEM_* settings are passed on, so a remote setting of yours shows up.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isLoopbackHost } from "./leaves-host.js";

export { isLoopbackHost };

export interface LeavesPath { name: string; ok: boolean; detail: string }
export interface LeavesResult { canaryCaught: boolean; outbound: Array<{ kind: string; target: string; path: string }>; paths: LeavesPath[] }

const here = (f: string): string => fileURLToPath(new URL(f, import.meta.url));
const PASS_THROUGH = ["PATH", "Path", "SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG"];

function childEnv(home: string, log: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of Object.keys(process.env)) if (PASS_THROUGH.includes(k) || /^(MONOMEM|ONEMEMORY)_/.test(k)) out[k] = process.env[k];
  return { ...out, MONOMEM_HOME: home, ONEMEMORY_HOME: home, MONOMEM_AUDIT_LOG: join(home, "audit.log"), MONOMEM_LEAVES_LOG: log, NO_COLOR: "1" };
}

/** The attempts the probe wrote since `from` lines. */
function attempts(log: string): Array<{ kind: string; target: string }> {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { kind: string; target: string });
}

/** Both deliberate test connections (fetch and raw socket) must be in the log. */
export function canariesCaught(seen: Array<{ kind: string; target: string }>): boolean {
  return seen.some((a) => a.kind === "fetch" && a.target.includes("monomem-canary.invalid")) && seen.some((a) => a.kind === "socket" && a.target.startsWith("192.0.2.1:"));
}

const CLI_STEPS: Array<{ name: string; args: string[] }> = [
  { name: "monomem add", args: ["add", "Leaves check note", "A note written by the leaves self-test."] },
  { name: "monomem search", args: ["search", "leaves"] },
  { name: "monomem ls", args: ["ls"] },
  { name: "monomem recall (session start)", args: ["recall"] },
  { name: "monomem who", args: ["who"] },
  { name: "monomem check", args: ["check"] },
  { name: "monomem export --format json", args: ["export", "--format", "json"] },
];

async function mcpSteps(home: string, log: string, warm = false): Promise<LeavesPath> {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const name = warm ? "MCP server, warm daemon (opt-in)" : "MCP server (save, search, list, catch-up, whoami)";
  const open = async (): Promise<InstanceType<typeof Client>> => {
    const transport = new StdioClientTransport({ command: process.execPath, args: ["--import", new URL("./leaves-probe.js", import.meta.url).href, here("./cli.js"), "mcp"], env: { ...childEnv(home, log), ...(warm ? { MONOMEM_WARM: "1" } : {}) } as Record<string, string>, stderr: "ignore" });
    const c = new Client({ name: "monomem-leaves", version: "1" });
    await c.connect(transport);
    return c;
  };
  let client = await open().catch(() => null);
  if (!client) return { name, ok: false, detail: "could not start" };
  try {
    if (warm) {
      // The first launch serves itself and starts the daemon; the second goes through it. The daemon runs under the same probe.
      await client.close().catch(() => undefined);
      for (let i = 0; i < 100 && !existsSync(join(home, "warm.json")); i++) await new Promise((r) => setTimeout(r, 100));
      client = await open().catch(() => null);
      if (!client) return { name, ok: false, detail: "could not start through the daemon" };
    }
    const calls: Array<[string, Record<string, unknown>]> = [
      ["memory_save", { title: "Leaves check", body: "Written by the leaves self-test." }],
      ["memory_search", { query: "leaves" }],
      ["memory_list", {}],
      ["memory_catch_up", {}],
      ["memory_catch_up", { action: "whoami" }],
    ];
    for (const [tool, args] of calls) {
      const r = (await client!.callTool({ name: tool, arguments: args })) as { isError?: boolean };
      if (r.isError) return { name, ok: false, detail: `${tool} returned an error` };
    }
    return { name, ok: true, detail: `${calls.length} tool calls answered` };
  } catch (e) {
    return { name, ok: false, detail: (e as Error).message };
  } finally {
    await client?.close().catch(() => undefined);
    if (warm) stopDaemon(home);
  }
}

/** The check started a daemon under its temporary folder: stop it, so the folder can be removed. */
function stopDaemon(home: string): void {
  try {
    process.kill((JSON.parse(readFileSync(join(home, "warm.json"), "utf8")) as { pid: number }).pid);
  } catch {
    /* none was started */
  }
}

export async function runLeaves(): Promise<LeavesResult> {
  const home = mkdtempSync(join(tmpdir(), "monomem-leaves-"));
  const log = join(home, "attempts.jsonl");
  const probe = new URL("./leaves-probe.js", import.meta.url).href;
  const result: LeavesResult = { canaryCaught: false, outbound: [], paths: [] };
  try {
    // Canary: a deliberate outside attempt, which must be caught (and is blocked), or the probe is not working.
    // Two canaries: a fetch, and a raw socket to a documentation-range address (192.0.2.1), so a broken socket patch cannot hide.
    spawnSync(process.execPath, ["--import", probe, "-e", "fetch('http://monomem-canary.invalid/').catch(() => {}); require('node:net').connect(80, '192.0.2.1').on('error', () => {})"], { env: childEnv(home, log), timeout: 20000 });
    result.canaryCaught = canariesCaught(attempts(log));
    const baseline = attempts(log).length;
    const mark = (path: string, from: number): void => {
      for (const a of attempts(log).slice(from)) result.outbound.push({ ...a, path });
    };
    const m = await mcpSteps(home, log);
    result.paths.push(m);
    mark(m.name, baseline);
    const wFrom = attempts(log).length;
    const w = await mcpSteps(home, log, true);
    result.paths.push(w);
    mark(w.name, wFrom);
    for (const s of CLI_STEPS) {
      const from = attempts(log).length;
      const r = await new Promise<{ code: number | null; err: string }>((res) => {
        const c = spawn(process.execPath, ["--import", probe, here("./cli.js"), ...s.args], { env: childEnv(home, log), stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        c.stderr.on("data", (d) => (err += String(d)));
        const t = setTimeout(() => c.kill(), 60_000);
        c.on("close", (code) => (clearTimeout(t), res({ code, err })));
      });
      // check exits 1 when it has warnings; both 0 and 1 mean it ran. Anything else (a crash, a kill) means it did not run to the end.
      const ran = r.code === 0 || (s.args[0] === "check" && r.code === 1);
      result.paths.push({ name: s.name, ok: ran, detail: ran ? "ran to the end" : `exit ${String(r.code)}: ${r.err.split("\n")[0]}` });
      mark(s.name, from);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return result;
}

/** The plain-words proof the command prints. */
export function renderLeaves(r: LeavesResult): string[] {
  const out = ["What leaves your machine? A check run just now on a temporary empty store (your own notes were not read or changed).", ""];
  for (const p of r.paths) {
    const n = r.outbound.filter((o) => o.path === p.name).length;
    out.push(`  ${p.name.padEnd(52)} ${n === 0 ? "0 outside connections" : `${n} OUTSIDE ATTEMPT${n === 1 ? "" : "S"}`}${p.ok ? "" : `   (did not finish: ${p.detail})`}`);
  }
  out.push("");
  if (!r.canaryCaught) {
    out.push("COULD NOT CHECK: the watcher did not catch a deliberate test connection, so a clean result would prove nothing.");
    return out;
  }
  out.push("The watcher works: a deliberate test connection was caught and blocked first.");
  if (r.outbound.length) {
    out.push("FAIL: these tried to reach an address outside this computer (each was blocked):");
    for (const o of r.outbound) out.push(`  ${o.path}: ${o.kind} to ${o.target}`);
    return out;
  }
  if (r.paths.some((p) => !p.ok)) {
    out.push("INCOMPLETE: no outside attempt was seen, but some steps did not finish (above), so they were not fully checked.");
    return out;
  }
  out.push("PASS: with default settings, none of these made a watched connection to an address outside this computer (tested on Windows only, Mac/Linux not run; see docs/what-leaves.md for what is not watched).");
  out.push("Not covered: commands you run on purpose that use the network (update, importing from a web address, a remote embeddings or sync setting you add), programs Monomem starts that use the network on their own, and what an agent app does with the text Monomem hands it.");
  return out;
}
