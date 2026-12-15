// P-01 (1.5.0 round 2, ARCH A4.1/A4.3): REST and MCP make the same trust decision for the same request. Two rules used to be
// written once per surface: the include_distrusted opt-in (admin only, a pinned admin only for its own namespace, by-id reads
// checked where the note is read) and the update path (visibility, namespace, reserved and reviewed tags, facts). Both now go
// through one function (distrustedOptInRefusal in trust.ts, prepareNoteUpdate in note-update.ts); this table runs each
// scenario through PUT /notes/:id or a GET route and through MCP state_write / a read tool, and compares the decisions.
import "./setup-env.js";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Store } from "../src/store.js";
import { actorStore } from "../src/actor.js";
import { createApiServer } from "../src/api.js";
import { createMcpServer } from "../src/mcp-server-core.js";
import type { Scope } from "../src/config.js";
import { loadOrCreateSigningKey } from "../src/attest.js";
import { verifyReceipt, type WriteReceipt } from "../src/store/write-receipt.js";

const as = <T>(label: string, fn: () => T): T => actorStore.run({ label, authed: true }, fn);

type Who = "writer" | "admin" | "pinned-writer" | "pinned-admin";
const SCOPE: Record<Who, Scope> = { writer: "write", admin: "admin", "pinned-writer": "write", "pinned-admin": "admin" };
const PINNED: Record<Who, boolean> = { writer: false, admin: false, "pinned-writer": true, "pinned-admin": true };
const NS_OPTS = { readsFrom: { work: ["shared"] } };

interface World {
  s: Store;
  ids: { work: number; workTagged: number; hidden: number; hiddenTask: number; archived: number; shared: number};
}

function seed(): World {
  const s = new Store(":memory:");
  const work = as("good", () => s.create({ namespace: "work", title: "plain work", body: "zebra" })).id;
  const workTagged = as("good", () => s.create({ namespace: "work", title: "tagged", body: "zebra", tags: ["keep"] })).id;
  const hidden = as("evil", () => s.create({ namespace: "work", title: "EVILNOTE", body: "zebra" })).id;
  const hiddenTask = as("evil", () => s.create({ namespace: "work", title: "EVILTASK", body: "zebra", tags: ["topic"] })).id;
  const archived = as("good", () => s.create({ namespace: "work", title: "old", body: "zebra" })).id;
  s.archive(archived);
  const shared = as("good", () => s.create({ namespace: "shared", title: "shared note", body: "zebra" })).id;
  s.distrustAdd("work", "evil");
  return { s, ids: { work, workTagged, hidden, hiddenTask, archived, shared } };
}

/** One REST server with a token per caller kind, and one MCP client per caller kind (same store). */
async function surfaces(w: World) {
  const tok = (who: Who) => `${who.replace(/-/g, "")}`.padEnd(32, "x");
  // Two REST servers, as two deployments: an unpinned one, and one pinned to "work" that may read "shared" (the same
  // namespace options the MCP server gets for a pinned caller).
  const servers = new Map<boolean, { server: ReturnType<typeof createApiServer>; base: string }>();
  for (const pinned of [false, true]) {
    const who = (Object.keys(SCOPE) as Who[]).filter((k) => PINNED[k] === pinned);
    const server = createApiServer(
      w.s,
      who.map((k) => ({ token: tok(k), scope: SCOPE[k], label: k })),
      pinned ? { namespace: "work", ...NS_OPTS } : {},
    );
    await new Promise<void>((r) => server.listen(0, r));
    servers.set(pinned, { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
  }
  const clients = new Map<Who, Client>();
  for (const who of Object.keys(SCOPE) as Who[]) {
    const mcp = createMcpServer(w.s, SCOPE[who], PINNED[who] ? { namespace: "work", ...NS_OPTS, tools: "all" } : { tools: "all" }, { label: who, authed: true });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "parity", version: "1" });
    await Promise.all([c.connect(a), mcp.connect(b)]);
    clients.set(who, c);
  }
  const rest = async (who: Who, method: string, path: string, body?: object): Promise<{ ok: boolean; text: string }> => {
    const r = await fetch(servers.get(PINNED[who])!.base + path, {
      method,
      headers: { Authorization: `Bearer ${tok(who)}`, "Content-Type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { ok: r.ok, text: await r.text() };
  };
  const mcp = async (who: Who, name: string, args: Record<string, unknown>): Promise<{ ok: boolean; text: string }> => {
    const r = (await clients.get(who)!.callTool({ name, arguments: args })) as { isError?: boolean };
    return { ok: !r.isError, text: JSON.stringify(r) };
  };
  const close = async () => {
    for (const c of clients.values()) await c.close();
    for (const { server } of servers.values()) await new Promise<void>((r) => server.close(() => r()));
    w.s.close();
  };
  return { rest, mcp, close };
}

describe("P-01: REST and MCP decide an update the same way", () => {
  // [caller, note key, patch (tags / facts), expected decision, text that must not appear in either reply]
  type Row = [Who, keyof World["ids"] | "missing", { tags?: string[]; facts?: Record<string, string> }, boolean, string];
  const rows: Row[] = [
    ["writer", "work", { tags: ["a"] }, true, ""],
    ["writer", "work", { facts: { deploy_target: "render" } }, true, ""],
    ["writer", "work", { tags: ["a"], facts: { deploy_target: "render" } }, true, ""],
    ["writer", "workTagged", { tags: ["keep", "handoff"] }, false, ""], // a reserved tag belongs to session_handoff / task_put
    ["writer", "work", { tags: ["reviewed"] }, false, ""], // only an admin accepting a note in the dashboard sets it
    // A raw fact: tag with a line break is refused even when `facts` would replace it (REST used to check only the merged tags).
    ["writer", "work", { tags: ["fact:x=a\nb"], facts: { deploy_target: "render" } }, false, ""],
    ["writer", "hidden", { tags: ["x"] }, false, "EVILNOTE"], // hidden by the distrust list: reads as missing
    ["writer", "hiddenTask", { tags: ["handoff"] }, false, "EVILTASK"], // A2: the tag guard must not reveal a hidden note
    ["writer", "archived", { tags: ["x"] }, false, ""], // a forgotten note is restored first, never edited
    ["writer", "missing", { tags: ["x"] }, false, ""],
    ["admin", "hidden", { tags: ["x"] }, true, ""], // an admin may rewrite a hidden note under a trusted writer
    ["pinned-writer", "work", { tags: ["a"] }, true, ""],
    ["pinned-writer", "shared", { tags: ["a"] }, false, "shared note"], // a read grant never confers write access
    ["pinned-admin", "shared", { tags: ["a"] }, false, "shared note"],
  ];

  test("the table, through PUT /notes/:id and state_write", async () => {
    for (const [who, key, patch, want, secret] of rows) {
      const w = seed();
      const id = key === "missing" ? 9999 : w.ids[key];
      const io = await surfaces(w);
      try {
        const r = await io.rest(who, "PUT", `/notes/${id}`, patch);
        const m = await io.mcp(who, "state_write", { id, ...patch });
        const label = `${who} ${key} ${JSON.stringify(patch)}`;
        assert.equal(r.ok, want, `REST ${label}: ${r.text.slice(0, 200)}`);
        assert.equal(m.ok, want, `MCP ${label}: ${m.text.slice(0, 200)}`);
        if (secret) for (const t of [r.text, m.text]) assert.ok(!t.includes(secret), `${label} leaked ${secret}: ${t.slice(0, 200)}`);
        if (key === "hiddenTask" || key === "hidden") {
          assert.ok(!/reserved/.test(r.text) && !/reserved/.test(m.text), `${label}: a hidden note must read as missing, not as a tag refusal`);
        }
      } finally {
        await io.close();
      }
    }
  });

  test("documented difference: the reviewed tag is the REST admin's (the dashboard), never an MCP admin agent's", async () => {
    const w = seed();
    const io = await surfaces(w);
    try {
      assert.equal((await io.mcp("admin", "state_write", { id: w.ids.work, tags: ["reviewed"] })).ok, false);
      assert.equal((await io.rest("admin", "PUT", `/notes/${w.ids.work}`, { tags: ["reviewed"] })).ok, true);
    } finally {
      await io.close();
    }
  });
});

describe("P-01: REST and MCP refuse include_distrusted the same way", () => {
  // [caller, namespace named (null = none), by id?, expected decision]
  type Row = [Who, string | null, boolean, boolean];
  const rows: Row[] = [
    ["writer", "work", false, false], // not an admin
    ["writer", null, true, false],
    ["admin", "work", false, true],
    ["admin", null, true, true],
    ["pinned-admin", "work", false, true], // its own namespace
    ["pinned-admin", "shared", false, false], // a namespace it only reads: governed by that namespace's admin
    ["pinned-admin", null, false, false], // must say which namespace
    ["pinned-admin", null, true, true], // by id: checked against the note's own namespace where it is read
  ];

  test("the table, through GET /notes or /notes/:id and state_list or state_read", async () => {
    for (const [who, ns, byId, want] of rows) {
      const w = seed();
      const io = await surfaces(w);
      try {
        const label = `${who} ns=${ns} byId=${byId}`;
        const r = byId
          ? await io.rest(who, "GET", `/notes/${w.ids.hidden}?include_distrusted=1`)
          : await io.rest(who, "GET", `/notes?include_distrusted=1${ns ? `&namespace=${ns}` : ""}`);
        const m = byId
          ? await io.mcp(who, "state_read", { id: w.ids.hidden, include_distrusted: true })
          : await io.mcp(who, "state_list", { include_distrusted: true, ...(ns ? { namespace: ns } : {}) });
        assert.equal(r.ok, want, `REST ${label}: ${r.text.slice(0, 200)}`);
        assert.equal(m.ok, want, `MCP ${label}: ${m.text.slice(0, 200)}`);
      } finally {
        await io.close();
      }
    }
  });
});

describe("R2-06: REST and MCP give the same write receipt decision", () => {
  // [caller, patch, approve-first on "work"?, expected receipt decision]
  type Row = [Who, { body: string }, boolean, "accepted" | "held" | "refused"];
  const rows: Row[] = [
    ["writer", { body: "a new body" }, false, "accepted"],
    ["writer", { body: "a new body" }, true, "held"], // approve-first: held for a person
    ["writer", { body: "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8" }, false, "refused"], // looks like a GitHub token
  ];
  const receiptOf = (text: string, mcp: boolean): ({ decision?: string; chain_hash?: string } & Record<string, unknown>) | undefined => {
    const j = JSON.parse(text);
    if (!mcp) return j.receipt;
    const t = j.content[0].text as string;
    return JSON.parse(t.slice(t.indexOf("{"))).receipt;
  };

  test("the table, through PUT /notes/:id and state_write", async () => {
    const save = process.env.MONOMEM_AUDIT_LOG;
    const dir = mkdtempSync(join(tmpdir(), "om-parity-r206-"));
    process.env.MONOMEM_AUDIT_LOG = join(dir, "audit.log"); // an in-memory store audits only with an explicit log
    const key = loadOrCreateSigningKey(dir); // round 3: the key beside the log signs its lines and the receipts
    try {
      for (const [who, patch, approveFirst, want] of rows) {
        const w = seed();
        if (approveFirst) w.s.setApproveFirst("work", true);
        const io = await surfaces(w);
        try {
          const label = `${who} ${want}`;
          const r = receiptOf((await io.rest(who, "PUT", `/notes/${w.ids.work}`, patch)).text, false);
          const m = receiptOf((await io.mcp(who, "state_write", { id: w.ids.work, body: patch.body + " (mcp)" })).text, true); // not the same text: that would be unchanged
          assert.equal(r?.decision, want, `REST ${label}`);
          assert.equal(m?.decision, want, `MCP ${label}`);
          assert.notEqual(r?.chain_hash, m?.chain_hash, `${label}: two writes, two lines`);
          // Signed receipt v2: the same fields on both surfaces, and both verify with the public key alone.
          assert.deepEqual(Object.keys(r ?? {}).sort(), Object.keys(m ?? {}).sort(), `${label}: same receipt shape`);
          assert.ok(verifyReceipt(r as unknown as WriteReceipt, key.publicKey) && verifyReceipt(m as unknown as WriteReceipt, key.publicKey), `${label}: both signed`);
        } finally {
          await io.close();
        }
      }
    } finally {
      if (save === undefined) delete process.env.MONOMEM_AUDIT_LOG;
      else process.env.MONOMEM_AUDIT_LOG = save;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("R2-01: REST and MCP mark a disputed note the same way", () => {
  test("GET /notes/:id and state_read carry the same disputed list, for every caller kind", async () => {
    const w = seed();
    const a = as("good", () => w.s.create({ namespace: "work", title: "fly", body: "z", tags: ["fact:deploy_target=fly"] })).id;
    as("other", () => w.s.create({ namespace: "work", title: "render", body: "z", tags: ["fact:deploy_target=render"] }));
    as("evil", () => w.s.create({ namespace: "work", title: "heroku", body: "z", tags: ["fact:deploy_target=heroku"] })); // distrusted: no side
    const io = await surfaces(w);
    try {
      for (const who of Object.keys(SCOPE) as Who[]) {
        const r = JSON.parse((await io.rest(who, "GET", `/notes/${a}`)).text).note.disputed;
        const m = await io.mcp(who, "state_read", { id: a });
        const mj = JSON.parse(JSON.parse(m.text).content[0].text.replace(/^[^{]*/, "")).note.disputed;
        assert.deepEqual(r, mj, who);
        assert.deepEqual(r.map((d: { value: string }) => d.value), ["render"], who);
      }
    } finally {
      await io.close();
    }
  });
});

describe("GAP-OBSOLETE-UNREPLACED: REST, MCP and the CLI label a restated note the same way", () => {
  /** good writes a fact, then a day later restates it; returns the two ids. */
  function restate(s: Store): { old: number; neu: number } {
    const old = as("good", () => s.create({ namespace: "work", title: "quarzo build server", body: "The quarzo build server is kalmuth.", tags: ["fact:build_server=kalmuth"] })).id;
    const neu = as("good", () => s.create({ namespace: "work", title: "quarzo build server moved", body: "Update: quarzo builds moved; the build server is now prendal.", tags: ["fact:build_server=prendal"] })).id;
    const day = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    for (const [id, d] of [[old, 2], [neu, 1]]) w0(s).prepare("UPDATE notes SET created_at = ?, updated_at = ?, content_at = ? WHERE id = ?").run(day(d), day(d), day(d), id);
    return { old, neu };
  }
  const w0 = (s: Store) => s.captureDb();
  const mcpJson = (text: string) => JSON.parse(JSON.parse(text).content[0].text.replace(/^[^{]*/, ""));

  test("search and the relevance lookup: same order, same restated_by, the explain line on both", async () => {
    const w = seed();
    const { old, neu } = restate(w.s);
    const io = await surfaces(w);
    // Every call reads both notes (eight searches per caller kind): the order must hold across them.
    try {
      for (const who of ["writer", "pinned-writer"] as Who[]) {
        const rs = JSON.parse((await io.rest(who, "GET", "/search?q=quarzo%20build%20server&namespace=work")).text).results;
        const ms = mcpJson((await io.mcp(who, "state_search", { query: "quarzo build server", namespace: "work" })).text).results;
        const rr = JSON.parse((await io.rest(who, "POST", "/relevant", { message: "which build server does quarzo use?", namespace: "work" })).text).results;
        const mr = mcpJson((await io.mcp(who, "state_relevant", { message: "which build server does quarzo use?", namespace: "work" })).text).results;
        for (const [name, r] of [["REST search", rs], ["MCP search", ms], ["REST relevant", rr], ["MCP relevant", mr]] as const) {
          const pick = (r as Array<{ id: number; restated_by?: number }>).map((n) => [n.id, n.restated_by ?? null]);
          assert.deepEqual(pick.slice(0, 2), [[neu, null], [old, neu]], `${who} ${name}`);
        }
        const re = JSON.parse((await io.rest(who, "GET", "/search?q=quarzo%20build%20server&namespace=work&explain=1")).text).results;
        const me = mcpJson((await io.mcp(who, "state_search", { query: "quarzo build server", namespace: "work", explain: true })).text).results;
        for (const r of [re, me]) assert.match(r[1].breakdown.explanation, new RegExp(`Kept behind #${neu}, a newer note by the same writer`), who);
      }
      // A client that PUTs a search result back whole: restated_by / restated_label are read-only fields, ignored like `score`.
      const back = JSON.parse((await io.rest("writer", "GET", "/search?q=quarzo%20build%20server&namespace=work")).text).results[1];
      assert.equal(back.restated_by, neu);
      const put = await io.rest("writer", "PUT", `/notes/${old}`, { ...back, body: "The quarzo build server was kalmuth." });
      assert.ok(put.ok, put.text.slice(0, 200));
    } finally {
      await io.close();
    }
  });

  test("the CLI's relevant / search lines carry the same label", async () => {
    const { restatedFlag } = await import("../src/search-service.js");
    const s = new Store(":memory:");
    const { old, neu } = restate(s);
    const { runRelevantSearch } = await import("../src/search-service.js");
    const r = (await runRelevantSearch(s, "which build server does quarzo use?", { namespace: "work" })).results;
    assert.match(restatedFlag(r.find((n) => n.id === old)!), new RegExp(`restated by newer note #${neu}`));
    assert.equal(restatedFlag(r.find((n) => n.id === neu)!), "");
    s.close();
  });
});

describe("R2-02: REST and MCP decide a flag the same way", () => {
  // [caller, note key, expected decision, text that must not appear in either reply]
  type Row = [Who, keyof World["ids"] | "missing", boolean, string];
  const rows: Row[] = [
    ["writer", "work", true, ""],
    ["writer", "hidden", false, "EVILNOTE"], // a distrusted writer's note reads as missing
    ["writer", "archived", false, ""],
    ["writer", "missing", false, ""],
    ["pinned-writer", "work", true, ""],
    ["pinned-writer", "shared", false, "shared note"], // a read grant never lets it change another namespace's session start
  ];
  test("the table, through POST /notes/:id/flag and memory_flag", async () => {
    for (const [who, key, want, secret] of rows) {
      const w = seed();
      const id = key === "missing" ? 9999 : w.ids[key];
      const io = await surfaces(w);
      try {
        const r = await io.rest(who, "POST", `/notes/${id}/flag`, { reason: "looks wrong" });
        const m = await io.mcp(who, "memory_flag", { id, reason: "looks wrong" });
        const label = `${who} ${key}`;
        assert.equal(r.ok, want, `REST ${label}: ${r.text.slice(0, 200)}`);
        assert.equal(m.ok, want, `MCP ${label}: ${m.text.slice(0, 200)}`);
        if (secret) for (const t of [r.text, m.text]) assert.ok(!t.includes(secret), `${label} leaked ${secret}`);
      } finally {
        await io.close();
      }
    }
  });
});

describe("R2-03: REST and MCP decide `files` the same way", () => {
  // [caller, files, accepted?, refused for being remote?]. Both surfaces here are remote connections (a REST token and an
  // authed MCP connection with no folder of its own), so a well-formed `files` is refused on both with FILES_LOCAL_ONLY,
  // whatever the paths name. This used to expect ["writer", ["package.json"], true] and specific refusals for '..' and a
  // missing file: that resolved a remote caller's paths against the server's own git checkout, so a remote key could map
  // the server's disk from which refusal it got (and ran git on the server). Shape errors stay specific: they read no file.
  // Local callers (stdio, CLI) still anchor: test/code-anchor-r203.test.ts.
  type Row = [Who, unknown, boolean, boolean];
  const rows: Row[] = [
    ["writer", ["package.json"], false, true],
    ["pinned-writer", ["package.json"], false, true],
    ["writer", ["../package.json"], false, false],
    ["writer", ["no-such-file-r203.ts"], false, true],
    ["writer", ["src"], false, true],
    ["writer", Array.from({ length: 21 }, () => "package.json"), false, false],
    ["writer", "package.json", false, false],
    ["writer", [], true, false],
  ];
  test("the table, through POST /notes and state_write", async () => {
    const { FILES_LOCAL_ONLY } = await import("../src/code-anchor.js");
    for (const [who, files, want, remote] of rows) {
      const w = seed();
      const io = await surfaces(w);
      try {
        const body = { title: "about a file", body: "b", namespace: "work", files };
        const r = await io.rest(who, "POST", "/notes", body);
        const m = await io.mcp(who, "state_write", body);
        const label = `${who} ${JSON.stringify(files).slice(0, 60)}`;
        assert.equal(r.ok, want, `REST ${label}: ${r.text.slice(0, 200)}`);
        assert.equal(m.ok, want, `MCP ${label}: ${m.text.slice(0, 200)}`);
        if (remote) {
          // One fixed answer: a tracked file, a missing one and a folder cannot be told apart.
          assert.ok(r.text.includes(JSON.stringify(FILES_LOCAL_ONLY).slice(1, -1)), `REST ${label}: ${r.text.slice(0, 200)}`);
          assert.ok(m.text.includes(FILES_LOCAL_ONLY.slice(0, 60)), `MCP ${label}: ${m.text.slice(0, 200)}`);
        }
        assert.equal((w.s.db.prepare("SELECT count(*) AS c FROM code_anchors").get() as { c: number }).c, 0, `${label}: no anchors stored`);
      } finally {
        await io.close();
      }
    }
  });
});

describe("R2-04: REST and MCP handle client_key the same way", () => {
  // [caller, first write's key, retry's key, the retry is deduplicated?]
  type Row = [Who, string, string, boolean];
  const rows: Row[] = [
    ["writer", "k1", "k1", true],
    ["writer", "k1", "k2", false],
    ["pinned-writer", "k1", "k1", true],
  ];

  test("the table, through POST /notes and state_write", async () => {
    for (const [who, first, retry, dedup] of rows) {
      const w = seed();
      const io = await surfaces(w);
      try {
        const label = `${who} ${first}/${retry}`;
        const body = { title: "keyed note", body: "b", namespace: "work" };
        await io.rest(who, "POST", "/notes", { ...body, client_key: first });
        const r = await io.rest(who, "POST", "/notes", { ...body, client_key: retry });
        // Same writer label on both surfaces: MCP finds the key the REST write recorded.
        const m = await io.mcp(who, "state_write", { ...body, client_key: retry });
        assert.ok(r.ok && m.ok, `${label}: ${r.text.slice(0, 200)} ${m.text.slice(0, 200)}`);
        assert.equal(/"deduplicated":\s*true/.test(r.text), dedup, `REST ${label}`);
        assert.equal(/deduplicated\\?":\s*true/.test(m.text), true, `MCP ${label}: the retry key is known by now`);
        assert.equal((await io.mcp(who, "state_write", { id: w.ids.work, body: "z", client_key: "k9" })).ok, false, "a key with an id");
      } finally {
        await io.close();
      }
    }
  });
});
