// The opt-in warm daemon: one long-lived process that keeps the Store and its caches warm and serves the MCP stdio protocol to
// thin launchers (client.ts) over 127.0.0.1. Started only by a launcher run with --warm / MONOMEM_WARM=1.
// Security: loopback only (random port), a 256-bit token in warm.json (0600; on Windows the folder's own permissions apply),
// the first line of every connection must carry it. Every connection has its own server, writer marker, chat label, namespace,
// folder, read-taint and sensitivity cap (src/mcp/stdio-conn.ts perConnection), taken from that launcher's hello, never shared.
import "../quiet-sqlite.js";
import "../legacy-env.js";
import { createServer, connect, type Socket } from "node:net";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { retryWhileLocked } from "../retry-locked.js";
import { Store } from "../store.js";
import { stdioSweep } from "../mcp-server-core.js";
import { DATA_DIR, DB_PATH, prepareDataDir } from "../config.js";
import { startStdioDailyBackup, startPlainCopyTimer } from "../backup-schedule.js";
import { resolveStartupNamespace } from "../namespace.js";
import { stdioWriter } from "../actor.js";
import { connectStdio } from "../mcp/stdio-conn.js";
import { parseSensitivity } from "../sensitivity.js";
import { audit } from "../security.js";
import { fingerprint, HELLO_MAX_BYTES, WARM_FILE } from "./shared.js";

const HELLO_MS = 5000;
const idleEnv = Number(process.env.MONOMEM_WARM_IDLE_MS);
const IDLE_MS = idleEnv > 0 ? idleEnv : 600_000;
const sha = (s: string): Buffer => createHash("sha256").update(s).digest();

/** Is a daemon already answering on the port in warm.json? (Two launchers can both start one; the second leaves.) */
function alreadyRunning(): Promise<boolean> {
  let port = 0;
  try {
    port = (JSON.parse(readFileSync(WARM_FILE, "utf8")) as { port: number }).port;
  } catch {
    return Promise.resolve(false);
  }
  return new Promise((res) => {
    const s = connect({ host: "127.0.0.1", port }, () => (s.destroy(), res(true)));
    s.on("error", () => res(false));
    s.setTimeout(1000, () => (s.destroy(), res(false)));
  });
}
if (await alreadyRunning()) process.exit(0);

prepareDataDir();
const store = retryWhileLocked(() => new Store(DB_PATH));
stdioSweep(store);
setInterval(() => stdioSweep(store), 3_600_000).unref();
startStdioDailyBackup(DB_PATH, DATA_DIR);
startPlainCopyTimer(store, DB_PATH, DATA_DIR);
setImmediate(() => store.warmBodyIndex());

const token = randomBytes(32).toString("hex");
const tokenHash = sha(token);
const myFp = fingerprint(process.env);
let active = 0;
let lastActive = Date.now();

function refuse(sock: Socket, why: string): void {
  sock.end(JSON.stringify({ ok: false, why }) + "\n");
}

async function accept(sock: Socket, hello: Record<string, unknown>, rest: Buffer): Promise<void> {
  if (typeof hello.t !== "string" || !timingSafeEqual(sha(hello.t), tokenHash)) return void sock.destroy(); // no answer for a wrong token
  if (hello.fp !== myFp) return refuse(sock, "settings or version differ");
  const cwd = hello.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd.length > 4096) return refuse(sock, "bad folder");
  const clientEnv = typeof hello.client === "string" ? hello.client : "";
  const maxRaw = typeof hello.max === "string" ? hello.max.trim() : "";
  const max = maxRaw ? parseSensitivity(maxRaw) : undefined;
  if (maxRaw && !max) return refuse(sock, "bad sensitivity cap");
  const { writer } = stdioWriter({ MONOMEM_CLIENT: clientEnv });
  active++;
  const { server } = await connectStdio(store, { stdin: sock, stdout: sock, cwd, writer, maxSensitivity: max ?? undefined, nsOpts: resolveStartupNamespace(cwd, { auto: true }), clientEnv, perConnection: true });
  sock.on("close", () => {
    active--;
    lastActive = Date.now();
    void server.close().catch(() => {});
  });
  sock.write(JSON.stringify({ ok: true }) + "\n");
  if (rest.length) sock.unshift(rest);
  sock.resume();
}

const srv = createServer((sock) => {
  sock.on("error", () => {});
  let buf = Buffer.alloc(0);
  const timer = setTimeout(() => sock.destroy(), HELLO_MS);
  const onData = (c: Buffer): void => {
    buf = Buffer.concat([buf, c]);
    const i = buf.indexOf(10);
    if (i < 0) return void (buf.length > HELLO_MAX_BYTES && sock.destroy());
    clearTimeout(timer);
    sock.off("data", onData);
    sock.pause();
    let hello: Record<string, unknown>;
    try {
      hello = JSON.parse(buf.toString("utf8", 0, i)) as Record<string, unknown>;
    } catch {
      return void sock.destroy();
    }
    accept(sock, hello ?? {}, buf.subarray(i + 1)).catch(() => sock.destroy());
  };
  sock.on("data", onData);
});

function shutdown(): void {
  try {
    if ((JSON.parse(readFileSync(WARM_FILE, "utf8")) as { token: string }).token === token) unlinkSync(WARM_FILE);
  } catch {
    /* already gone */
  }
  srv.close();
  store.close();
  process.exit(0);
}

srv.listen(0, "127.0.0.1", () => {
  const port = (srv.address() as { port: number }).port;
  const tmp = `${WARM_FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ port, token, pid: process.pid }), { mode: 0o600 });
  renameSync(tmp, WARM_FILE);
  audit({ op: "warm.start", label: "warm-daemon", kind: "connection", detail: `warm daemon listening on 127.0.0.1:${port}` });
});
setInterval(() => active === 0 && Date.now() - lastActive > IDLE_MS && shutdown(), Math.min(5000, IDLE_MS)).unref();
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
