// Attestation v3: an export's signature covers the whole record, including the sensitivity label, confidence, the
// replaced-by link and the history. A v2 attestation left those out, so an edited export could still import as verified
// with a lowered label or planted earlier versions. v2 still verifies (old backups must restore), but for such a note the
// fields it does not cover are claims: the label is at least "internal" and the replaced-by link is not restored.
import "./setup-env.js";
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sign } from "node:crypto";
import { Store, type ImportNote, type ImportReport } from "../src/store.js";
import { actorStore } from "../src/actor.js";
import { canonicalJson, contentHash, loadOrCreateSigningKey, type SigningKey } from "../src/attest.js";

const as = <T>(label: string, fn: () => T): T => actorStore.run({ label, authed: true }, fn);
const SID = "33333333-3333-4333-8333-333333333333";

async function importInto(b: Store, notes: ImportNote[]): Promise<{ created: Awaited<ReturnType<Store["importNotes"]>>; report: ImportReport }> {
  const report: ImportReport = { quarantined: [], rejected: [] };
  const created = await b.importNotes(structuredClone(notes), { report, dedupe: false });
  return { created, report };
}

/** A version-2 attestation exactly as 1.4.1 up to this release wrote it (the bytes are copied from the old attest.ts). */
function signV2(key: SigningKey, n: any, exportedAt = "2026-06-01T00:00:00.000Z"): ImportNote {
  const hash = contentHash(n.title, n.body, n.tags);
  const bytes = JSON.stringify([
    "monomem-attest-v2", SID, n.id, n.namespace, hash, n.written_by ?? "", n.created_by ?? "", n.updated_at,
    n.attested_writer ?? "", n.attested_by ?? "", [...(n.merged_from_writers ?? [])].sort(),
    n.created_at ?? "", n.source ?? "", n.expires_at ?? "", n.archived_at ?? "", Number.isFinite(n.rev) ? n.rev : 0, exportedAt,
  ]);
  const sig = sign(null, Buffer.from(bytes), key.privateKey).toString("base64url");
  return { ...n, attestation: { v: 2, server_id: SID, key_id: key.keyId, content_hash: hash, sig, exported_at: exportedAt } };
}

describe("attestation v3 covers label, confidence, replaced-by link and history", () => {
  let dir: string;
  let a: Store;
  let ids: { secret: number; old: number; repl: number };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "om-attest-v3-"));
    a = new Store(":memory:");
    const secret = as("alice", () => a.create({ title: "db password rotation", body: "rotate on the 1st", sensitivity: "private", confidence: 0.6 })).id;
    as("alice", () => a.update(secret, { body: "rotate on the 1st and the 15th" }));
    as("alice", () => a.update(secret, { body: "rotate on the 1st, the 15th and after an incident" }));
    const old = as("alice", () => a.create({ title: "deploy day", body: "Fridays" })).id;
    const repl = as("alice", () => a.create({ title: "deploy day (new)", body: "Tuesdays" })).id;
    a.archive(old);
    (a as any).db.prepare("UPDATE notes SET superseded_by = ?, superseded_at = ? WHERE id = ?").run(repl, "2026-06-01T00:00:00.000Z", old);
    ids = { secret, old, repl };
  });
  afterEach(() => {
    a.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const exported = (): any[] => a.exportBatch(0, 1000, { attest: true, history: true }) as any[];
  const trusting = (): Store => {
    const b = new Store(":memory:");
    const id = a.identity();
    b.attesterAdd({ public_key: id.public_key, server_id: id.server_id });
    return b;
  };
  const byId = (notes: any[], id: number): any => notes.find((n) => n.id === id);

  test("an export signs v3, with the history, and the untouched export verifies", async () => {
    const notes = exported();
    const s = byId(notes, ids.secret);
    assert.equal(s.attestation.v, 3);
    assert.equal(s.sensitivity, "private");
    assert.equal(s.history.length, 2, "two earlier versions travel with the note");
    assert.equal(byId(notes, ids.old).superseded_by, ids.repl);
    const b = trusting();
    const r = await importInto(b, notes);
    assert.equal(r.report.attestations!.verified, 3, JSON.stringify(r.report.attestations));
    assert.equal(r.report.attestations!.older_version, undefined, "v3 is covered whole");
    const made = r.created.find((n) => n.title === "db password rotation")!;
    assert.equal(b.read(made.id)!.sensitivity, "private");
    const oldMade = r.created.find((n) => n.title === "deploy day")!;
    assert.equal(b.read(oldMade.id)!.superseded_by, r.created.find((n) => n.title === "deploy day (new)")!.id, "the signed link is restored");
    b.close();
  });

  test("tampering with the label, confidence, link or any history entry breaks a v3 signature", async () => {
    const base = exported();
    const tweaks: Array<[string, number, (n: any) => void]> = [
      ["sensitivity lowered", ids.secret, (n) => (n.sensitivity = "public")],
      ["sensitivity removed (reads as internal)", ids.secret, (n) => delete n.sensitivity],
      ["sensitivity null", ids.old, (n) => (n.sensitivity = null)],
      ["sensitivity added", ids.old, (n) => (n.sensitivity = "public")],
      ["confidence raised", ids.secret, (n) => (n.confidence = 1)],
      ["confidence added", ids.old, (n) => (n.confidence = 0.99)],
      ["superseded_by re-pointed", ids.old, (n) => (n.superseded_by = ids.secret)],
      ["superseded_by removed", ids.old, (n) => delete n.superseded_by],
      ["superseded_by planted", ids.repl, (n) => (n.superseded_by = ids.old)],
      ["superseded_at changed", ids.old, (n) => (n.superseded_at = "2001-01-01T00:00:00.000Z")],
      ["history entry edited", ids.secret, (n) => (n.history[1].body = "rotate never")],
      ["history entry planted", ids.secret, (n) => n.history.push({ ...n.history[1], version: 0, body: "planted" })],
      ["history planted on a note with none", ids.repl, (n) => (n.history = [{ version: 1, title: "x", body: "planted", tags: [] }])],
      ["history entry removed", ids.secret, (n) => n.history.pop()],
      ["history reordered", ids.secret, (n) => n.history.reverse()],
      ["history stripped", ids.secret, (n) => delete n.history],
      ["history entry writer changed", ids.secret, (n) => (n.history[0].written_by = "mallory")],
    ];
    for (const [name, id, f] of tweaks) {
      const c = structuredClone(base);
      f(byId(c, id));
      const b = trusting();
      const rep = (await importInto(b, c)).report.attestations!;
      assert.equal(rep.verified, 2, `${name}: the edited note must not verify (${JSON.stringify(rep)})`);
      assert.equal(rep.unverified, 1, name);
      b.close();
    }
  });

  test("the signed form is canonical: key order and an explicit default do not matter", async () => {
    const c = structuredClone(exported());
    const s = byId(c, ids.secret);
    // Every history entry rebuilt with its keys in reverse order (another tool may write JSON keys in any order).
    s.history = s.history.map((e: Record<string, unknown>) => Object.fromEntries(Object.entries(e).reverse()));
    byId(c, ids.old).sensitivity = "internal"; // the default, said out loud
    byId(c, ids.repl).history = []; // an empty history is no history
    const b = trusting();
    const rep = (await importInto(b, c)).report.attestations!;
    assert.equal(rep.verified, 3, JSON.stringify(rep));
    b.close();
    assert.equal(canonicalJson({ b: 1, a: [{ d: 2, c: null }] }), canonicalJson({ a: [{ c: null, d: 2 }], b: 1 }));
    assert.notEqual(canonicalJson([1, 2]), canonicalJson([2, 1]), "arrays keep their order");
  });

  test("a v2 attestation still verifies, but its label is at least internal and its link is not restored", async () => {
    const key = loadOrCreateSigningKey(join(dir, "k2"));
    // The same notes as a 1.4.1-era export: signed v2, which never covered these fields, then edited in transit.
    const v2 = exported().map((n) => {
      const { attestation: _drop, ...plain } = n;
      return signV2(key, plain);
    });
    const tampered = structuredClone(v2);
    byId(tampered, ids.secret).sensitivity = "public"; // was private: v2 does not notice
    byId(tampered, ids.secret).history[0].body = "planted earlier version";
    byId(tampered, ids.old).superseded_by = ids.secret; // re-pointed at another note in the file
    const b = new Store(":memory:");
    b.attesterAdd({ public_key: key.publicKey, server_id: SID });
    const r = await importInto(b, tampered);
    const att = r.report.attestations!;
    assert.equal(att.verified, 3, "old backups keep importing as verified");
    assert.equal(att.older_version, 3, "the report says the older format did not cover everything");
    const secret = r.created.find((n) => n.title === "db password rotation")!;
    assert.equal(b.read(secret.id)!.sensitivity ?? "internal", "internal", "a lowered label is raised back to the default, not trusted");
    assert.ok(b.read(secret.id)!.attested_writer, "the note itself still counts as verified");
    const hist = b.historyOf(secret.id);
    assert.ok(hist.length > 0 && hist.every((h) => h.imported === true && h.written_by === ""), "history is kept only as unverified claims");
    const oldMade = r.created.find((n) => n.title === "deploy day")!;
    assert.equal(b.read(oldMade.id)!.superseded_by, undefined, "an unsigned replaced-by link is not restored");
    b.close();

    // A label above the default is kept as claimed (raising a label is never the dangerous direction).
    const b2 = new Store(":memory:");
    b2.attesterAdd({ public_key: key.publicKey, server_id: SID });
    const r2 = await importInto(b2, v2);
    const kept = r2.created.find((n) => n.title === "db password rotation")!;
    assert.equal(b2.read(kept.id)!.sensitivity, "private");
    b2.close();
  });

  test("MONOMEM_ATTEST_MIN_VERSION=3 refuses a v2 attestation", async () => {
    const key = loadOrCreateSigningKey(join(dir, "k3"));
    const v2 = exported().map((n) => {
      const { attestation: _drop, ...plain } = n;
      return signV2(key, plain);
    });
    const b = new Store(":memory:");
    b.attesterAdd({ public_key: key.publicKey, server_id: SID });
    process.env.MONOMEM_ATTEST_MIN_VERSION = "3";
    try {
      const att = (await importInto(b, v2)).report.attestations!;
      assert.equal(att.verified, 0);
      assert.equal(att.reasons["attestation version too old"], 3, JSON.stringify(att));
    } finally {
      delete process.env.MONOMEM_ATTEST_MIN_VERSION;
      b.close();
    }
  });
});
