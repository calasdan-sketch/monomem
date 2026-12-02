// Preloaded (node --import) by `monomem leaves` into the processes it checks. It watches every way node code reaches the
// network (sockets, fetch, DNS, UDP), writes each attempt at an address outside this computer to the file named by
// MONOMEM_LEAVES_LOG (one JSON line), and BLOCKS it, so the check itself never sends anything out. Loopback is allowed
// (the local dashboard and tests use it); named pipes and unix sockets are allowed (they are on this computer).
// Not covered: a program started by Monomem (curl, git, ...) is a different process with its own network use.
import net from "node:net";
import dns from "node:dns";
import dgram from "node:dgram";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isLoopbackHost } from "./leaves-host.js";

const LOG = process.env.MONOMEM_LEAVES_LOG;
const note = (kind: string, target: string): void => {
  const line = JSON.stringify({ kind, target, pid: process.pid }) + "\n";
  try {
    if (LOG) appendFileSync(LOG, line);
    else process.stderr.write(`[leaves] ${line}`);
  } catch {
    /* a log that cannot be written must not change what the checked program does */
  }
};
const blocked = (what: string): Error => Object.assign(new Error(`blocked by monomem leaves: ${what}`), { code: "ELEAVES" });

const origConnect = net.Socket.prototype.connect as (...a: unknown[]) => net.Socket;
net.Socket.prototype.connect = function (this: net.Socket, ...args: unknown[]): net.Socket {
  // net.connect() hands connect() its arguments already normalised, as [options, callback]
  const a0 = Array.isArray(args[0]) ? (args[0] as unknown[])[0] : args[0];
  let host: string | undefined;
  let port: unknown;
  if (a0 && typeof a0 === "object") {
    const o = a0 as { path?: string; host?: string; port?: unknown };
    if (o.path) return origConnect.apply(this, args);
    host = o.host ?? "localhost";
    port = o.port;
  } else if (typeof a0 === "number" || (typeof a0 === "string" && /^\d+$/.test(a0))) {
    host = typeof args[1] === "string" ? args[1] : "localhost";
    port = a0;
  } else {
    return origConnect.apply(this, args); // a pipe path
  }
  if (isLoopbackHost(host)) return origConnect.apply(this, args);
  note("socket", `${host}:${String(port)}`);
  const err = blocked(`${host}:${String(port)}`);
  process.nextTick(() => this.destroy(err));
  return this;
} as typeof net.Socket.prototype.connect;

const origFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  let host = "";
  try {
    host = new URL(typeof input === "string" || input instanceof URL ? input : input.url).hostname;
  } catch {
    /* an unparsable URL cannot reach anything; let fetch say so */
  }
  if (host && !isLoopbackHost(host)) {
    note("fetch", host);
    throw blocked(host);
  }
  return origFetch(input, init);
}) as typeof fetch;

type AnyFn = (...a: unknown[]) => unknown;
const lastFn = (a: unknown[]): AnyFn | undefined => [...a].reverse().find((x) => typeof x === "function") as AnyFn | undefined;

const origLookup = dns.lookup as unknown as AnyFn;
(dns as unknown as Record<string, unknown>).lookup = Object.assign(function (host: unknown, ...rest: unknown[]) {
  if (typeof host === "string" && host && !isLoopbackHost(host)) {
    note("dns", host);
    const cb = lastFn(rest);
    process.nextTick(() => cb?.(blocked(host)));
    return {};
  }
  return origLookup(host, ...rest);
}, origLookup);
for (const name of ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveMx", "resolveNs", "resolveSrv", "resolveTxt", "reverse"]) {
  const orig = (dns as unknown as Record<string, AnyFn>)[name];
  if (typeof orig !== "function") continue;
  (dns as unknown as Record<string, unknown>)[name] = function (host: unknown, ...rest: unknown[]) {
    if (typeof host === "string" && !isLoopbackHost(host)) {
      note("dns", host);
      process.nextTick(() => lastFn(rest)?.(blocked(host)));
      return;
    }
    return orig(host, ...rest);
  };
}
const p = dns.promises as unknown as Record<string, AnyFn>;
for (const name of ["lookup", "resolve", "resolve4", "resolve6", "resolveAny", "resolveTxt", "reverse"]) {
  const orig = p[name];
  if (typeof orig !== "function") continue;
  p[name] = async (host: unknown, ...rest: unknown[]) => {
    if (typeof host === "string" && !isLoopbackHost(host)) {
      note("dns", host);
      throw blocked(host);
    }
    return orig(host, ...rest);
  };
}

// dns.Resolver / dns.promises.Resolver (c-ares sends its own UDP, so the dgram patch would not see it)
const RESOLVER_METHODS = ["resolve", "resolve4", "resolve6", "resolveAny", "resolveCname", "resolveMx", "resolveNs", "resolveSrv", "resolveTxt", "reverse"];
for (const [proto, isPromise] of [[dns.Resolver.prototype, false], [dns.promises.Resolver.prototype, true]] as const) {
  const pr = proto as unknown as Record<string, AnyFn>;
  for (const name of RESOLVER_METHODS) {
    const orig = pr[name];
    if (typeof orig !== "function") continue;
    pr[name] = function (this: unknown, host: unknown, ...rest: unknown[]) {
      if (typeof host === "string" && !isLoopbackHost(host)) {
        note("dns", host);
        if (isPromise) return Promise.reject(blocked(host));
        process.nextTick(() => lastFn(rest)?.(blocked(host)));
        return;
      }
      return orig.call(this, host, ...rest);
    };
  }
}

// dgram connect(port, [address], [cb]): without it a later send(msg) has no address to check
const origDgramConnect = dgram.Socket.prototype.connect as unknown as AnyFn;
(dgram.Socket.prototype as unknown as Record<string, unknown>).connect = function (this: dgram.Socket, ...args: unknown[]) {
  const addr = typeof args[1] === "string" ? args[1] : "localhost";
  if (!isLoopbackHost(addr)) {
    note("udp", addr);
    process.nextTick(() => lastFn(args)?.(blocked(addr)));
    return;
  }
  return origDgramConnect.apply(this, args);
};

const origSend = dgram.Socket.prototype.send as unknown as AnyFn;
(dgram.Socket.prototype as unknown as Record<string, unknown>).send = function (this: dgram.Socket, ...args: unknown[]) {
  // send(msg, [offset, length,] port, address, cb) or send(msg, port, address, cb): the address is the last string before the callback
  const strings = args.filter((x): x is string => typeof x === "string");
  const addr = strings.length > 1 ? strings[strings.length - 1] : strings[0] ?? "localhost";
  if (!isLoopbackHost(addr)) {
    note("udp", addr);
    const cb = lastFn(args);
    process.nextTick(() => cb?.(blocked(addr)));
    return;
  }
  return origSend.apply(this, args);
};

syncBuiltinESMExports();
