// Opt-in warm launcher (`monomem-mcp --warm`, `monomem mcp --warm` or MONOMEM_WARM=1): a thin forwarder from this process's
// stdin/stdout to a long-lived local daemon (daemon.ts). It loads only node built-ins and config, so it starts fast. Anything
// that goes wrong (no daemon yet, wrong token, different settings, slow answer) means: serve in this process, exactly as
// without --warm.
import { connect, type Socket } from "node:net";
import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { daemonEnv, fingerprint, HELLO_MAX_BYTES, WARM_FILE } from "./shared.js";

const ACK_MS = 3000;
const here = (f: string): URL => new URL(f, import.meta.url);

/** Connect, say who we are, wait for the one-line answer. Resolves the socket (paused, answer consumed) or why not. */
function handshake(port: number, token: string): Promise<Socket | "refused" | "down"> {
  return new Promise((resolve) => {
    const sock = connect({ host: "127.0.0.1", port });
    let buf = Buffer.alloc(0);
    const fail = (v: "refused" | "down"): void => (sock.destroy(), resolve(v));
    const timer = setTimeout(() => fail("down"), ACK_MS);
    sock.once("error", () => (clearTimeout(timer), fail("down")));
    sock.once("connect", () => {
      const hello = { t: token, cwd: process.cwd(), client: process.env.MONOMEM_CLIENT ?? "", max: process.env.MONOMEM_STDIO_MAX_SENSITIVITY ?? "", fp: fingerprint(process.env) };
      sock.write(JSON.stringify(hello) + "\n");
    });
    const onData = (c: Buffer): void => {
      buf = Buffer.concat([buf, c]);
      const i = buf.indexOf(10);
      if (i < 0) return void (buf.length > HELLO_MAX_BYTES && fail("down"));
      clearTimeout(timer);
      sock.off("data", onData);
      sock.pause();
      let ok = false;
      try {
        ok = (JSON.parse(buf.toString("utf8", 0, i)) as { ok?: boolean }).ok === true;
      } catch {
        /* not an answer from our daemon */
      }
      if (!ok) return fail("refused");
      sock.unshift(buf.subarray(i + 1));
      resolve(sock);
    };
    sock.on("data", onData);
  });
}

function startDaemon(): void {
  const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(here("./daemon.js"))], { detached: true, stdio: "ignore", windowsHide: true, env: daemonEnv(process.env) });
  child.on("error", () => {});
  child.unref();
}

async function serveHere(): Promise<void> {
  const bundle = here("../mcp-stdio.bundle.js");
  await import(existsSync(bundle) ? bundle.href : here("../mcp-stdio.js").href);
}

let info: { port: number; token: string } | null = null;
try {
  const j = JSON.parse(readFileSync(WARM_FILE, "utf8")) as { port?: unknown; token?: unknown };
  if (typeof j.port === "number" && typeof j.token === "string") info = { port: j.port, token: j.token };
} catch {
  /* no daemon file yet */
}
const sock = info ? await handshake(info.port, info.token) : "down";
if (typeof sock === "string") {
  // "down": nothing answered, start one for next time (this call is served here, so it is never slower than without --warm).
  // "refused": a daemon is running with other settings or another version: leave it alone.
  if (sock === "down") startDaemon();
  await serveHere();
} else {
  sock.on("close", () => process.exit(0));
  sock.on("error", () => process.exit(1));
  process.stdin.on("end", () => sock.end());
  process.stdin.pipe(sock);
  sock.pipe(process.stdout);
  sock.resume();
}
