// Unreleased (B): `monomem review held ... --server <url>` reviews the held writes of a server on another machine through its
// REST routes, with the admin key from MONOMEM_ADMIN_TOKEN (never a command-line option), https:// only (plain http:// for
// this computer only), no redirect followed, and the same output as the local command.
import "./setup-env.js";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Store, QuarantinedError } from "../src/store.js";
import { createApiServer } from "../src/api.js";
import { actorStore, setProcessWriter } from "../src/actor.js";
import { ADMIN_TOKEN_ENV, serverBase } from "../src/cli/held-remote.js";

const CLI = join(process.cwd(), "dist/src/cli.js");
const TTY = "data:text/javascript,Object.assign(process.stdin,{isTTY:true});Object.assign(process.stdout,{isTTY:true})";
const ADMIN = "a".repeat(40);
const READER = "r".repeat(40);
const KEY = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const HELD_AT = "2026-12-20T10:00:00.000Z";
const OLDER_HELD_AT = "2026-12-18T10:00:00.000Z";
const FIX_AT = "2026-12-19T10:00:00.000Z";

function hold(fn: () => unknown): number {
  try {
    fn();
  } catch (e) {
    if (e instanceof QuarantinedError) return e.quarantineId;
    throw e;
  }
  assert.fail("the write was not held");
}

/** The same fixture in a fresh store, so a local and a remote run can be compared on twins with the same ids. */
function fixture(db: string): { s: Store; edit: number; fresh: number; price: number; fix: number } {
  const s = new Store(db);
  const n = s.create({ namespace: "work", title: "deploy", body: "line one\nwe deploy with pnpm\nline three" });
  s.setApproveFirst("work", true);
  s.setApproveFirst("pricing", true);
  const edit = actorStore.run({ label: "claude", authed: true }, () => hold(() => s.update(n.id, { body: "line one\nwe deploy with yarn\nline three" })));
  const fresh = actorStore.run({ label: "cursor", authed: true }, () => hold(() => s.create({ namespace: "work", title: "Long one", body: "x".repeat(450) + "\u001b[31m red" })));
  const price = actorStore.run({ label: "cursor", authed: true }, () => hold(() => s.create({ namespace: "pricing", title: "Acme price is $50", body: "per seat" })));
  setProcessWriter("cli");
  const fix = s.create({ namespace: "pricing", title: "Acme price corrected to $40", body: "per seat" }).id;
  setProcessWriter("");
  // Fixed times, so two stores made a few milliseconds apart print the same: the price hold is older than its correction.
  const db_ = (s as any).db;
  db_.prepare("UPDATE quarantine SET created_at = ?").run(HELD_AT);
  db_.prepare("UPDATE quarantine SET created_at = ? WHERE id = ?").run(OLDER_HELD_AT, price);
  db_.prepare("UPDATE notes SET created_at = ?, updated_at = ? WHERE id = ?").run(FIX_AT, FIX_AT, fix);
  return { s, edit, fresh, price, fix };
}

function run(args: string[], env: NodeJS.ProcessEnv, o: { tty?: boolean; input?: string } = {}): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...(o.tty ? ["--import", TTY] : []), CLI, ...args], { env, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    child.stdin.end(o.input ?? "");
  });
}

async function listen(http: Server): Promise<string> {
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
}
async function closeHttp(http: Server): Promise<void> {
  http.closeAllConnections();
  await new Promise<void>((r) => http.close(() => r()));
}

/** Two twin stores: `local` for the local command, `served` behind a REST server the remote command talks to. */
async function twins(): Promise<{ dir: string; localEnv: NodeJS.ProcessEnv; remoteEnv: NodeJS.ProcessEnv; base: string; local: ReturnType<typeof fixture>; served: ReturnType<typeof fixture>; done: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "om-heldremote-"));
  const local = fixture(join(dir, "local.db"));
  local.s.close();
  const served = fixture(join(dir, "served.db"));
  const http = createApiServer(served.s, [
    { token: ADMIN, scope: "admin", label: "boss" },
    { token: READER, scope: "read", label: "reader" },
  ]);
  const base = await listen(http);
  // The remote run has no database of its own: it must not need one.
  const localEnv = { ...process.env, MONOMEM_HOME: dir, MONOMEM_DB_PATH: join(dir, "local.db") };
  const remoteEnv = { ...process.env, MONOMEM_HOME: join(dir, "elsewhere"), MONOMEM_DB_PATH: join(dir, "elsewhere", "none.db"), [ADMIN_TOKEN_ENV]: ADMIN };
  return {
    dir, localEnv, remoteEnv, base, local, served,
    done: async () => {
      await closeHttp(http);
      served.s.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("B --server: where the key may go", () => {
  test("https anywhere; plain http only for localhost, 127.0.0.1 and ::1; no user, password, query or fragment", () => {
    assert.deepEqual(serverBase("https://memory.example.net"), { base: "https://memory.example.net" });
    assert.deepEqual(serverBase("https://memory.example.net/monomem/"), { base: "https://memory.example.net/monomem" });
    for (const ok of ["http://localhost:8790", "http://127.0.0.1:8790", "http://[::1]:8790", "HTTP://LOCALHOST:8790/"]) assert.ok("base" in serverBase(ok), ok);
    for (const bad of ["http://memory.example.net", "http://192.168.1.5:8790", "http://127.0.0.2:8790", "http://localhost.example.net", "http://[::ffff:127.0.0.1]:8790"]) {
      const r = serverBase(bad);
      assert.ok("error" in r && /refusing plain http:\/\//.test(r.error), `${bad}: ${JSON.stringify(r)}`);
    }
    for (const bad of ["ftp://memory.example.net", "memory.example.net", "https://user:pw@memory.example.net", "https://memory.example.net/?key=1", "https://memory.example.net/#x"]) {
      assert.ok("error" in serverBase(bad), bad);
    }
  });

  test("the key comes from MONOMEM_ADMIN_TOKEN only: an option is refused without echoing it, and a missing variable is named", async () => {
    const dir = mkdtempSync(join(tmpdir(), "om-heldkey-"));
    try {
      const env: NodeJS.ProcessEnv = { ...process.env, MONOMEM_HOME: dir, MONOMEM_DB_PATH: join(dir, "state.db") };
      delete env[ADMIN_TOKEN_ENV];
      for (const args of [["--token", "SECRETVALUE"], ["--token=SECRETVALUE"], ["--admin-key=SECRETVALUE"], ["--key", "SECRETVALUE"]]) {
        const r = await run(["review", "held", "list", "--server", "https://memory.example.net", ...args], env);
        assert.equal(r.status, 1);
        assert.match(r.stderr, /read from MONOMEM_ADMIN_TOKEN only, never from a command-line option/);
        assert.ok(!r.stderr.includes("SECRETVALUE") && !r.stdout.includes("SECRETVALUE"), args.join(" "));
      }
      const none = await run(["review", "held", "--server", "http://127.0.0.1:9"], env);
      assert.equal(none.status, 1);
      assert.match(none.stderr, /set MONOMEM_ADMIN_TOKEN to an admin key of that server first/);
      const plain = await run(["review", "held", "--server", "http://10.1.2.3:8790"], { ...env, [ADMIN_TOKEN_ENV]: ADMIN });
      assert.equal(plain.status, 1);
      assert.match(plain.stderr, /refusing plain http:\/\/ to 10\.1\.2\.3:8790/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("B --server: the same commands, the same output", () => {
  test("list and show print exactly what the local command prints", async () => {
    const t = await twins();
    try {
      for (const args of [["review", "held"], ["review", "held", "list"], ["review", "held", "show", String(t.served.edit)], ["review", "held", "show", String(t.served.fresh)], ["review", "held", "show", String(t.served.price)]]) {
        const local = await run(args, t.localEnv);
        const remote = await run([...args, "--server", t.base], t.remoteEnv);
        assert.equal(local.status, 0, local.stderr);
        assert.equal(remote.status, 0, remote.stderr);
        assert.equal(remote.stdout, local.stdout, args.join(" "));
      }
      // What the comparison covers: the cut preview, the line-by-line change, and what was saved since.
      const list = await run(["review", "held", "--server", t.base], t.remoteEnv);
      assert.match(list.stdout, /body: x{200}…/);
      const show = await run(["review", "held", "show", String(t.served.edit), "--server", t.base], t.remoteEnv);
      assert.match(show.stdout, /- we deploy with pnpm\n\s+\+ we deploy with yarn/);
      assert.ok(!show.stdout.includes("\u001b"));
      const since = await run(["review", "held", "show", String(t.served.price), "--server", t.base], t.remoteEnv);
      assert.match(since.stdout, /Since this was held, 1 newer note in pricing:/);
      const missing = await run(["review", "held", "show", "999", "--server", t.base], t.remoteEnv);
      assert.equal(missing.status, 1);
      assert.equal(missing.stderr.trim(), "No held write with id 999");
    } finally {
      await t.done();
    }
  });

  test("reject --reason: the same words; recorded under the admin key's name, not as a person", async () => {
    const t = await twins();
    try {
      const local = await run(["review", "held", "reject", String(t.local.fresh), "--reason", "  too long  "], t.localEnv);
      const remote = await run(["review", "held", "reject", String(t.served.fresh), "--reason", "  too long  ", "--server", t.base], t.remoteEnv);
      assert.equal(remote.status, 0, remote.stderr);
      assert.equal(remote.stdout, local.stdout);
      assert.equal(remote.stdout.trim(), `Rejected held write #${t.served.fresh}. Reason saved: "too long"`);
      const row = (t.served.s as any).db.prepare("SELECT rejected_by, by_person, reason FROM held_rejections").get();
      assert.deepEqual({ ...row }, { rejected_by: "boss", by_person: 0, reason: "too long" });
      const plain = await run(["review", "held", "reject", String(t.served.edit), "--server", t.base], t.remoteEnv);
      assert.equal(plain.stdout.trim(), `Rejected held write #${t.served.edit}.`);
      const secret = await run(["review", "held", "reject", String(t.served.price), "--reason", `see ${KEY}`, "--server", t.base], t.remoteEnv);
      assert.equal(secret.status, 1);
      assert.match(secret.stderr, /^Error: the reason looks like it holds a secret/);
      assert.ok(!secret.stderr.includes(KEY));
      assert.ok(t.served.s.getQuarantine(t.served.price), "nothing was rejected");
      const missing = await run(["review", "held", "reject", "999", "--server", t.base], t.remoteEnv);
      assert.equal(missing.status, 1);
      assert.equal(missing.stderr.trim(), "No held write with id 999");
    } finally {
      await t.done();
    }
  });

  test("approve and keep-history: refused without a terminal; at one, the same gate, checks and words as the local command", async () => {
    const t = await twins();
    try {
      for (const action of ["approve", "keep-history"]) {
        const r = await run(["review", "held", action, String(t.served.edit), "--server", t.base], t.remoteEnv);
        assert.equal(r.status, 1);
        assert.match(r.stderr, /^Refused: review held (approve|keep-history) \d+ lowers this store's protection/);
      }
      assert.ok(t.served.s.getQuarantine(t.served.edit), "nothing happened");
      // At a terminal: keep-history with nothing newer is refused before the typed yes, as locally.
      const early = await run(["review", "held", "keep-history", String(t.served.edit), "--server", t.base], t.remoteEnv, { tty: true, input: "yes\n" });
      const earlyLocal = await run(["review", "held", "keep-history", String(t.local.edit)], t.localEnv, { tty: true, input: "yes\n" });
      assert.equal(early.status, 1);
      assert.match(early.stderr, /nothing newer on the same topic was saved in "work"/);
      assert.doesNotMatch(early.stdout, /Type "yes"/);
      assert.equal(early.stderr, earlyLocal.stderr);
      const pairs: Array<[string[], string[]]> = [
        [["review", "held", "approve", String(t.local.edit)], ["review", "held", "approve", String(t.served.edit), "--server", t.base]],
        [["review", "held", "keep-history", String(t.local.price)], ["review", "held", "keep-history", String(t.served.price), "--server", t.base]],
      ];
      for (const [l, r] of pairs) {
        const local = await run(l, t.localEnv, { tty: true, input: "yes\n" });
        const remote = await run(r, t.remoteEnv, { tty: true, input: "yes\n" });
        assert.equal(local.status, 0, local.stderr);
        assert.equal(remote.status, 0, remote.stderr);
        assert.equal(remote.stdout, local.stdout, r.join(" "));
      }
      assert.equal(t.served.s.getQuarantine(t.served.edit), null);
      assert.equal(t.served.s.read(1)!.body, "line one\nwe deploy with yarn\nline three");
      assert.match((await run(["review", "held", "approve", "999", "--server", t.base], t.remoteEnv, { tty: true, input: "yes\n" })).stderr, /no held write with id 999/);
    } finally {
      await t.done();
    }
  });

  test("a wrong key, a read key, a redirect and no server fail in plain words and never print the key", async () => {
    const t = await twins();
    const redirect = createServer((_req, res) => {
      res.writeHead(302, { location: `${t.base}/quarantine` });
      res.end();
    });
    const redirectBase = await listen(redirect);
    try {
      const wrong = await run(["review", "held", "--server", t.base], { ...t.remoteEnv, [ADMIN_TOKEN_ENV]: "w".repeat(40) });
      assert.equal(wrong.status, 1);
      assert.equal(wrong.stderr.trim(), "Error: the server did not accept the key in MONOMEM_ADMIN_TOKEN");
      const reader = await run(["review", "held", "--server", t.base], { ...t.remoteEnv, [ADMIN_TOKEN_ENV]: READER });
      assert.equal(reader.status, 1);
      assert.match(reader.stderr, /^Error: this token lacks the required 'admin' scope/);
      const moved = await run(["review", "held", "--server", redirectBase], t.remoteEnv);
      assert.equal(moved.status, 1);
      assert.match(moved.stderr, /answered with a redirect; it was not followed/);
      await closeHttp(redirect);
      const gone = await run(["review", "held", "--server", redirectBase], t.remoteEnv);
      assert.equal(gone.status, 1);
      assert.match(gone.stderr, /^Error: could not reach http:\/\/127\.0\.0\.1:\d+/);
      for (const r of [wrong, reader, moved, gone]) assert.ok(!(r.stdout + r.stderr).includes(ADMIN) && !(r.stdout + r.stderr).includes(READER));
      // What a server says is printed as data: a terminal control code in its answer does not reach the screen.
      const hostile = createServer((_req, res) => {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "boom \u001b]0;owned\u0007\u001b[2J" }));
      });
      const hostileBase = await listen(hostile);
      const h = await run(["review", "held", "--server", hostileBase], t.remoteEnv);
      await closeHttp(hostile);
      assert.equal(h.status, 1);
      assert.match(h.stderr, /^Error: boom /);
      assert.ok(!h.stderr.includes("\u001b") && !h.stderr.includes("\u0007"), JSON.stringify(h.stderr));
      assert.ok(t.served.s.getQuarantine(t.served.edit), "nothing was decided");
    } finally {
      if (redirect.listening) await closeHttp(redirect);
      await t.done();
    }
  });
});

describe("B the routes it uses", () => {
  test("GET /quarantine/:id and the list's limit and preview: admin only, a namespace-pinned admin sees its own, a cut is marked", async () => {
    const dir = mkdtempSync(join(tmpdir(), "om-heldroutes-"));
    const f = fixture(join(dir, "state.db"));
    const PINNED = "p".repeat(40);
    const http = createApiServer(f.s, [
      { token: ADMIN, scope: "admin", label: "boss" },
      { token: READER, scope: "read", label: "reader" },
      { token: PINNED, scope: "admin", label: "pin", namespace: "pricing" },
    ]);
    const base = await listen(http);
    const get = (p: string, tok = ADMIN) => fetch(base + p, { headers: { authorization: `Bearer ${tok}` } });
    try {
      assert.equal((await get(`/quarantine/${f.fresh}`, READER)).status, 403);
      const one: any = await (await get(`/quarantine/${f.fresh}`)).json();
      assert.equal(one.quarantine.id, f.fresh);
      assert.equal(one.quarantine.body.length, 450 + "\u001b[31m red".length, "in full");
      assert.equal((await get("/quarantine/999")).status, 404);
      assert.equal((await get(`/quarantine/${f.fresh}`, PINNED)).status, 404, "another namespace's held write is not found");
      assert.equal((await get(`/quarantine/${f.price}`, PINNED)).status, 200);
      const cut: any = await (await get("/quarantine?preview=10&limit=2")).json();
      assert.equal(cut.quarantine.length, 2);
      const long = cut.quarantine.find((q: any) => q.id === f.fresh);
      assert.deepEqual([long.body, long.body_cut], ["x".repeat(10), true]);
      const edit = cut.quarantine.find((q: any) => q.id === f.edit);
      assert.deepEqual([edit.body, edit.body_cut], ["line one\nw", true]);
      assert.equal((await get("/quarantine?preview=abc")).status, 400);
      const all: any = await (await get("/quarantine")).json();
      assert.equal(all.quarantine.find((q: any) => q.id === f.fresh).body_cut, undefined, "no preview asked: bodies in full, as the dashboard reads them");
    } finally {
      await closeHttp(http);
      f.s.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
