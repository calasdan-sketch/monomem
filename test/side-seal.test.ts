// Unreleased (verifier round 2): the side tables whose text is sealed at rest, under `encrypt enable` and `disable`.
// - Rejection reasons are marked sealed by a column (reason_sealed), not by their first letters: a plain reason that
//   starts with "v3:" was shown to agents as "[reason sealed ...]", stayed plain after enable, and stopped every disable.
//   A new reason that starts with "v3:" is refused; at disable a value marked sealed that is not sealed text is plain.
// - Flag reasons and observed evidence were never sealed by enable nor opened by disable (lost for good once the key
//   file went). Now both are, in the same transaction as the note bodies.
// - Something sealed that does not open stops the disable, and says what can be done: keep encryption on, or
//   --drop-unreadable (a person at a terminal types yes), which replaces it with a line saying it was lost (never a note's
//   text) and records that in the audit log. No other key file is offered: none can open it together with the notes.
import "./setup-env.js";
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store, QuarantinedError, ValidationError } from "../src/store.js";
import { actorStore, setProcessWriter } from "../src/actor.js";
import { encryptV3, ensureKey, isV3Envelope, keyPath } from "../src/crypto.js";
import { PROJECT_ROOT } from "../src/config.js";
import * as taintMod from "../src/taint.js";
import { cleanReason, withRejectedBefore } from "../src/store/rejections.js";
import { holdByRescan } from "../src/store/flags.js";
import { LOST_TEXT } from "../src/store/side-seal.js";

const TT: any = taintMod;
afterEach(() => {
  setProcessWriter("");
  TT.setTtyCheck?.(undefined);
});
const as = <T>(label: string, fn: () => T): T => actorStore.run({ label, authed: true }, fn);
const raw = (s: Store): any => (s as any).db;
const OTHER_KEY = randomBytes(32); // fake: a key this store never had
const LOOKS_SEALED = "v3:old API, see note 4"; // plain text that only starts like sealed text

/** A store in its own folder (the key goes beside the database), with one rejected edit, one flag and one evidence list. */
function seeded(dir: string, reason = "we use pnpm"): { s: Store; db: string; noteId: number } {
  const db = join(dir, "state.db");
  const s = new Store(db, { auditLog: join(dir, "audit.log") });
  const n = s.create({ namespace: "work", title: "deploy", body: "we deploy with pnpm" }, { evidence: [{ kind: "file", ref: "pnpm-lock.yaml:1" }] });
  s.setApproveFirst("work", true);
  let qid = 0;
  try {
    as("claude", () => s.update(n.id, { body: "we deploy with yarn" }));
  } catch (e) {
    if (!(e instanceof QuarantinedError)) throw e;
    qid = e.quarantineId;
  }
  assert.ok(qid, "the edit was held");
  setProcessWriter("cli");
  TT.setTtyCheck(() => true);
  s.rejectQuarantine(qid, { reason });
  setProcessWriter("");
  TT.setTtyCheck(undefined);
  s.setApproveFirst("work", false);
  as("codex", () => s.flagNote(n.id, "the lock file says pnpm"));
  return { s, db, noteId: n.id };
}
const rejectionRow = (s: Store): { id: number; reason: string; reason_sealed: number } => raw(s).prepare("SELECT id, reason, reason_sealed FROM held_rejections ORDER BY id DESC LIMIT 1").get();
const flagRow = (s: Store): { id: number; note_id: number; reason: string } => raw(s).prepare("SELECT id, note_id, reason FROM note_flags ORDER BY id DESC LIMIT 1").get();
const evidenceRow = (s: Store): { note_id: number; note_rev: number; items: string } => raw(s).prepare("SELECT note_id, note_rev, items FROM note_evidence LIMIT 1").get();
/** The line a read of the note shows agents (memory_read adds it: store/rejections.ts withRejectedBefore). */
const shownReason = (s: Store, noteId: number): string => String(withRejectedBefore(s, s.read(noteId)!).rejected_before?.[0] ?? "");
function inDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "om-sideseal-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("rejection reasons: sealed is a column, not a prefix", () => {
  test("a new reason that starts with v3: is refused, and nothing is rejected", () => {
    assert.throws(() => cleanReason("v3:old API, see note 4"), (e: unknown) => e instanceof ValidationError && /cannot start with "v3:"/.test((e as Error).message) && /nothing was rejected/.test((e as Error).message));
    assert.throws(() => cleanReason("  v3:x"), /cannot start with "v3:"/, "after trimming");
    assert.equal(cleanReason("version 3: old API").reason, "version 3: old API");
    assert.equal(cleanReason("V3: old API").reason, "V3: old API", "only the exact sealed prefix");
  });

  test("a plain reason that starts like sealed text reads as itself, and enable then disable keep it", () => {
    inDir((dir) => {
      const { s, db, noteId } = seeded(dir);
      // Written before the refusal existed: plain, marked plain, but starting like sealed text.
      raw(s).prepare("UPDATE held_rejections SET reason = ? WHERE id = ?").run(LOOKS_SEALED, rejectionRow(s).id);
      assert.match(shownReason(s, noteId), /reason by a person: "v3:old API, see note 4"/, "before: [reason sealed: the key is missing]");
      const key = ensureKey(dir);
      s.encryptAll(key);
      const sealed = rejectionRow(s);
      assert.equal(sealed.reason_sealed, 1, "enable seals it (before: it stayed plain)");
      assert.ok(isV3Envelope(sealed.reason) && !sealed.reason.includes("old API"));
      assert.match(shownReason(s, noteId), /"v3:old API, see note 4"/, "reads back while sealed");
      s.decryptAll(key); // before: refused, with nothing to clear it
      s.close();
      rmSync(keyPath(dir));
      const after = new Store(db);
      assert.deepEqual([rejectionRow(after).reason, rejectionRow(after).reason_sealed], [LOOKS_SEALED, 0]);
      assert.match(shownReason(after, noteId), /"v3:old API, see note 4"/);
      after.close();
    });
  });

  test("at disable, a reason marked sealed that is not sealed text is taken as plain", () => {
    inDir((dir) => {
      const { s, noteId } = seeded(dir);
      const key = ensureKey(dir);
      s.encryptAll(key);
      raw(s).prepare("UPDATE held_rejections SET reason = 'v3:not sealed at all' WHERE id = ?").run(rejectionRow(s).id); // reason_sealed is still 1
      s.decryptAll(key);
      assert.deepEqual([rejectionRow(s).reason, rejectionRow(s).reason_sealed], ["v3:not sealed at all", 0]);
      assert.match(shownReason(s, noteId), /"v3:not sealed at all"/);
      s.close();
    });
  });

  test("a table from an earlier build (no reason_sealed): sealed text is marked sealed, anything else plain", () => {
    const s = new Store(":memory:");
    raw(s).exec(`CREATE TABLE held_rejections (id INTEGER PRIMARY KEY, held_id INTEGER NOT NULL, op TEXT NOT NULL, target_id INTEGER, namespace TEXT NOT NULL,
      writer TEXT NOT NULL, rejected_by TEXT NOT NULL, by_person INTEGER NOT NULL DEFAULT 0, at TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', text_hash TEXT, sensitivity TEXT, hash_key TEXT)`);
    setProcessWriter("cli"); // an operator write never asks about rejections, so the first look is the read below
    const n = s.create({ namespace: "work", title: "deploy", body: "pnpm" });
    setProcessWriter("");
    const ins = raw(s).prepare("INSERT INTO held_rejections (held_id, op, target_id, namespace, writer, rejected_by, by_person, at, reason) VALUES (?, 'update', ?, 'work', 'claude', 'cli', 1, ?, ?)");
    ins.run(1, n.id, new Date().toISOString(), LOOKS_SEALED);
    ins.run(2, n.id, new Date().toISOString(), encryptV3("sealed reason", OTHER_KEY, "rejection|2"));
    const lines = withRejectedBefore(s, s.read(n.id)!).rejected_before!; // the read adds the column
    assert.deepEqual(raw(s).prepare("SELECT reason_sealed AS f FROM held_rejections ORDER BY id").all().map((r: any) => r.f), [0, 1]);
    assert.ok(lines.some((l) => l.includes('"v3:old API, see note 4"')));
    assert.ok(lines.some((l) => /reason sealed: the key is missing/.test(l)));
    s.close();
  });
});

describe("flag reasons and evidence: sealed by enable, opened by disable", () => {
  test("enable seals the ones already there; disable opens them; reads work throughout", () => {
    inDir((dir) => {
      const { s, db, noteId } = seeded(dir);
      assert.equal(flagRow(s).reason, "the lock file says pnpm", "plain without a key");
      assert.equal(evidenceRow(s).items, JSON.stringify([{ kind: "file", ref: "pnpm-lock.yaml:1" }]));
      const key = ensureKey(dir);
      s.encryptAll(key);
      assert.ok(isV3Envelope(flagRow(s).reason) && !flagRow(s).reason.includes("pnpm"), "enable seals the flag reason (before: left plain)");
      assert.ok(isV3Envelope(evidenceRow(s).items) && !evidenceRow(s).items.includes("pnpm-lock"), "and the evidence");
      const sealedRead = s.read(noteId)!;
      assert.equal(sealedRead.flagged![0].reason, "the lock file says pnpm");
      assert.equal(sealedRead.evidence![0].ref, "pnpm-lock.yaml:1");
      const surfaces = s.encryptionSurfaces({ dataDir: dir, dbPath: db });
      const line = (name: string): any => surfaces.find((x) => x.surface === name);
      assert.deepEqual([line("flag reasons").encrypted, line("flag reasons").sealed, line("flag reasons").plain], ["yes", 1, 0]);
      assert.deepEqual([line("observed evidence").encrypted, line("observed evidence").sealed], ["yes", 1]);
      assert.deepEqual([line("rejection reasons").encrypted, line("rejection reasons").sealed], ["yes", 1]);
      s.decryptAll(key);
      s.close();
      rmSync(keyPath(dir)); // what `monomem encrypt disable` does after the commit
      const after = new Store(db);
      assert.equal(flagRow(after).reason, "the lock file says pnpm", "disable opens it (before: '[reason sealed: the key is missing]' for good)");
      assert.equal(evidenceRow(after).items, JSON.stringify([{ kind: "file", ref: "pnpm-lock.yaml:1" }]));
      const read = after.read(noteId)!;
      assert.equal(read.flagged![0].reason, "the lock file says pnpm");
      assert.equal(read.evidence![0].ref, "pnpm-lock.yaml:1");
      after.close();
    });
  });

  test("a flag reason that starts with v3: is refused; an older plain one reads as itself", () => {
    const s = new Store(":memory:");
    const n = as("claude", () => s.create({ title: "t", body: "b" }));
    assert.throws(() => as("codex", () => s.flagNote(n.id, "v3:the API moved")), /cannot start with "v3:"/);
    as("codex", () => s.flagNote(n.id, "the API moved"));
    raw(s).prepare("UPDATE note_flags SET reason = ?").run(LOOKS_SEALED); // written before the refusal
    assert.equal(s.read(n.id)!.flagged![0].reason, LOOKS_SEALED, "before: [reason sealed: the key is missing]");
    s.close();
  });

  test("a check --rescan hold's label is sealed with a key, like any flag reason", () => {
    inDir((dir) => {
      ensureKey(dir);
      const s = new Store(join(dir, "state.db"));
      const n = s.create({ title: "t", body: "b" });
      holdByRescan(s, { id: n.id, rev: n.rev, namespace: n.namespace }, "rescan", "prompt-injection phrase");
      assert.ok(isV3Envelope(flagRow(s).reason));
      assert.equal(s.read(n.id)!.flagged![0].reason, "prompt-injection phrase");
      s.close();
    });
  });
});

describe("disable when something sealed does not open", () => {
  test("it stops and changes nothing, naming the way out; --drop-unreadable replaces those values and records it", () => {
    inDir((dir) => {
      const { s, noteId } = seeded(dir);
      const key = ensureKey(dir);
      s.encryptAll(key);
      // Sealed with another key (or damaged): one rejection reason, one flag reason, one evidence list.
      const r = rejectionRow(s);
      raw(s).prepare("UPDATE held_rejections SET reason = ? WHERE id = ?").run(encryptV3("lost reason", OTHER_KEY, `rejection|${r.id}`), r.id);
      const f = flagRow(s);
      raw(s).prepare("UPDATE note_flags SET reason = ? WHERE id = ?").run(encryptV3("lost flag", OTHER_KEY, `flag|${f.note_id}|${f.id}`), f.id);
      const e = evidenceRow(s);
      raw(s).prepare("UPDATE note_evidence SET items = ?").run(encryptV3("[]", OTHER_KEY, `evidence|${e.note_id}|${e.note_rev}`));
      const before = raw(s).prepare("SELECT body_enc FROM notes WHERE id = ?").get(noteId).body_enc;
      assert.throws(
        () => s.decryptAll(key),
        (err: unknown) =>
          err instanceof ValidationError &&
          /^nothing was changed: 1 rejection reason, 1 flag reason, 1 evidence list did not open with this store's key/.test(err.message) &&
          /No key file can open them together with the notes, so the choices are: keep encryption on/.test(err.message) &&
          /monomem encrypt disable --drop-unreadable` in a terminal/.test(err.message) &&
          !/Put back the key/.test(err.message) // before: a way out that cannot work
      );
      assert.equal(raw(s).prepare("SELECT body_enc FROM notes WHERE id = ?").get(noteId).body_enc, before, "the note bodies are still sealed: all of it rolled back");
      assert.equal(rejectionRow(s).reason_sealed, 1);
      s.decryptAll(key, { dropUnreadable: true });
      assert.deepEqual([rejectionRow(s).reason, rejectionRow(s).reason_sealed], [LOST_TEXT, 0]);
      assert.equal(flagRow(s).reason, LOST_TEXT);
      assert.deepEqual(JSON.parse(evidenceRow(s).items), [{ kind: "output", ref: LOST_TEXT }]);
      assert.equal(raw(s).prepare("SELECT body_enc FROM notes WHERE id = ?").get(noteId).body_enc, null, "the bodies were opened");
      s.close();
      const log = readFileSync(join(dir, "audit.log"), "utf8");
      assert.match(log, /"op":"encrypt-disable-dropped"[^\n]*"detail":"1 rejection reason, 1 flag reason, 1 evidence list"/);
      assert.ok(!log.includes("lost reason") && !log.includes("lost flag"));
    });
  });

  test("a note body that does not open still stops it, --drop-unreadable or not", () => {
    inDir((dir) => {
      const { s, noteId } = seeded(dir);
      const key = ensureKey(dir);
      s.encryptAll(key);
      raw(s).prepare("UPDATE notes SET body_enc = ? WHERE id = ?").run(encryptV3("x", OTHER_KEY, "x").replace(/^v3:/, "v2:"), noteId);
      assert.throws(() => s.decryptAll(key, { dropUnreadable: true }));
      s.close();
    });
  });

  test("the command line: --drop-unreadable is accepted by disable only, needs a person at a terminal, and the refusal names it", () => {
    inDir((dir) => {
      const { s, db } = seeded(dir);
      const key = ensureKey(dir);
      s.encryptAll(key);
      const f = flagRow(s);
      raw(s).prepare("UPDATE note_flags SET reason = ? WHERE id = ?").run(encryptV3("lost flag", OTHER_KEY, `flag|${f.note_id}|${f.id}`), f.id);
      s.close();
      const TTY = "data:text/javascript,Object.assign(process.stdin,{isTTY:true});Object.assign(process.stdout,{isTTY:true})";
      const cli = (args: string[], o: { tty?: boolean; input?: string } = {}) =>
        spawnSync(process.execPath, [...(o.tty ? ["--import", TTY] : []), join(PROJECT_ROOT, "dist", "src", "cli.js"), "encrypt", ...args], {
          encoding: "utf8",
          input: o.input ?? "",
          env: { ...process.env, MONOMEM_DB_PATH: db, MONOMEM_AUDIT_LOG: join(dir, "audit.log") },
        });
      const refused = cli(["disable"]);
      assert.notEqual(refused.status, 0);
      assert.match(refused.stderr, /1 flag reason did not open with this store's key/);
      assert.match(refused.stderr, /--drop-unreadable/);
      assert.ok(existsSync(keyPath(dir)), "the key file is kept");
      assert.match(cli(["enable", "--drop-unreadable"]).stderr, /unknown option "--drop-unreadable"/);
      // It replaces data for good: from a script it is refused, and nothing changes.
      const script = cli(["disable", "--drop-unreadable"], { input: "yes\n" });
      assert.equal(script.status, 1);
      assert.match(script.stderr, /Refused: Replacing the reasons, evidence and file references that do not open with a line saying they were lost replaces data for good, so a person must run it in a terminal/);
      assert.ok(existsSync(keyPath(dir)), "still encrypted");
      const no = cli(["disable", "--drop-unreadable"], { tty: true, input: "no\n" });
      assert.equal(no.status, 1);
      assert.match(no.stderr, /Not confirmed; nothing changed\./);
      assert.ok(existsSync(keyPath(dir)));
      const done = cli(["disable", "--drop-unreadable"], { tty: true, input: "yes\n" });
      assert.equal(done.status, 0, done.stderr);
      assert.equal(existsSync(keyPath(dir)), false, "the key file is removed");
      const after = new Store(db);
      assert.equal(flagRow(after).reason, LOST_TEXT);
      after.close();
    });
  });
});
