// 1.14.0 review, round 4: with no key file, the hook kept an event unsealed only when the store said it held no sealed
// notes, and dropped it when it could not tell. That lost events on plain stores whose database could not be read at all
// (a damaged file, no permission, a file held open on Windows), with a message that claimed the store was sealed. Now a
// marker beside the database (state.db.sealed) says a store is sealed without opening it, and so do a few other signs:
// MONOMEM_KEY_FILE set, a key that `encrypt disable` moved aside, sealed events already in the spool. With no sign the event
// is kept, as before 1.14.0, and the message says only what is known.
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureKey, keyPath } from "../src/crypto.js";
import { Store } from "../src/store.js";
import { captureHook } from "../src/hook.js";
import { SPOOL_FILE } from "../src/capture.js";
import { sealedMarkerPath } from "../src/store/key-marks.js";
import { foreignEntries } from "../src/uninstall.js";
import { stoppedPid } from "./key-busy.js";

const PROMPT = "remember the deploy steps zorbquintavelle";

/** A data folder; `sealed` gives it an encrypted store (a fake, throwaway key) with one sealed note. */
function folder(sealed: boolean): { dir: string; db: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "om-sealed-mark-"));
  const db = join(dir, "state.db");
  if (sealed) ensureKey(dir);
  const s = new Store(db);
  s.create({ namespace: "work", title: "t", body: "a body" });
  s.close();
  if (sealed) new Store(db).close(); // a store that opens with a key and sealed notes gets the marker
  return { dir, db, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The database file is damaged: nothing can open it, so the hook cannot look inside. */
function damage(db: string): void {
  for (const f of [db + "-wal", db + "-shm"]) rmSync(f, { force: true });
  writeFileSync(db, "this is not a sqlite database".repeat(200));
}

async function hook(dir: string, db: string): Promise<{ r: string; said: string; spooled: string }> {
  const said: string[] = [];
  const realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((x: string) => (said.push(String(x)), true)) as typeof process.stderr.write;
  let r: string;
  try {
    r = await captureHook("user-prompt", { session_id: "s1", cwd: dir, prompt: PROMPT }, { dataDir: dir, dbPath: db, env: { MONOMEM_CAPTURE: "on" } });
  } finally {
    process.stderr.write = realWrite;
  }
  const spool = join(dir, SPOOL_FILE);
  return { r, said: said.join(""), spooled: existsSync(spool) ? readFileSync(spool, "utf8") : "" };
}

// ---- the hook ---------------------------------------------------------------------------------------------------------

test("a plain store whose database cannot be read: the event is kept for later, as before, and nothing claims it is sealed", async () => {
  const w = folder(false);
  try {
    damage(w.db);
    const h = await hook(w.dir, w.db);
    assert.equal(h.r, "spooled", h.said);
    assert.match(h.said, /keeping the event for later/);
    assert.doesNotMatch(h.said, /sealed/);
    assert.ok(h.spooled.includes("zorbquintavelle"), "the event was not kept");
  } finally {
    w.done();
  }
});

test("a sealed store whose database cannot be read and whose key file is missing: dropped, and the message says what is known", async () => {
  const w = folder(true);
  try {
    assert.ok(existsSync(sealedMarkerPath(w.db)), "no marker");
    unlinkSync(keyPath(w.dir));
    damage(w.db);
    const h = await hook(w.dir, w.db);
    assert.equal(h.r, "dropped", h.said);
    assert.match(h.said, /the store could not be read to see whether its notes are sealed, and the marker state\.db\.sealed beside it says its notes are sealed, and an event is never kept unsealed/);
    assert.doesNotMatch(h.said, /this store holds sealed notes/);
    assert.ok(!h.spooled.includes("zorbquintavelle"), "the prompt was spooled unsealed");
  } finally {
    w.done();
  }
});

for (const [sign, make, said] of [
  ["MONOMEM_KEY_FILE is set", (_dir: string) => (process.env.MONOMEM_KEY_FILE = join(_dir, "usb", "monomem.key")), /MONOMEM_KEY_FILE is set/],
  ["a key moved aside by encrypt disable", (dir: string) => writeFileSync(`${keyPath(dir)}.disabling-${stoppedPid()}`, "x"), /a key that `encrypt disable` moved aside is beside it/],
  ["sealed events in the spool", (dir: string) => writeFileSync(join(dir, SPOOL_FILE), JSON.stringify({ spool_id: "a", sealed: "v2:AAAA" }) + "\n"), /the spool already holds sealed events/],
] as const) {
  test(`a store that cannot be read, no marker, but ${sign}: the event is dropped and the message names that sign`, async () => {
    const w = folder(false);
    const before = process.env.MONOMEM_KEY_FILE;
    try {
      damage(w.db);
      make(w.dir);
      const h = await hook(w.dir, w.db);
      assert.equal(h.r, "dropped", h.said);
      assert.match(h.said, said);
      assert.match(h.said, /could not be read to see whether its notes are sealed/);
      assert.ok(!h.spooled.includes("zorbquintavelle"), "the prompt was spooled unsealed");
    } finally {
      if (before === undefined) delete process.env.MONOMEM_KEY_FILE;
      else process.env.MONOMEM_KEY_FILE = before;
      w.done();
    }
  });
}

// ---- the marker -------------------------------------------------------------------------------------------------------

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const cli = (dir: string, args: string[]) => {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...process.env, MONOMEM_HOME: dir, HOME: dir, MONOMEM_DB_PATH: join(dir, "state.db") }, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
};

test("encrypt enable writes the marker, and encrypt disable removes it when it commits", () => {
  const w = folder(false);
  try {
    assert.ok(!existsSync(sealedMarkerPath(w.db)));
    const on = cli(w.dir, ["encrypt", "enable"]);
    assert.equal(on.status, 0, on.out);
    assert.ok(existsSync(sealedMarkerPath(w.db)), "encrypt enable wrote no marker");
    assert.doesNotMatch(readFileSync(sealedMarkerPath(w.db), "latin1"), /a body/, "the marker holds note text");
    const off = cli(w.dir, ["encrypt", "disable", "--yes"]);
    assert.equal(off.status, 0, off.out);
    assert.ok(!existsSync(sealedMarkerPath(w.db)), "encrypt disable left the marker");
  } finally {
    w.done();
  }
});

test("a store sealed before 1.14.0 gets the marker on its first open with its key; one with sealed notes and its key missing keeps it", () => {
  const w = folder(true);
  try {
    unlinkSync(sealedMarkerPath(w.db)); // sealed by a version that wrote no marker
    new Store(w.db).close();
    assert.ok(existsSync(sealedMarkerPath(w.db)), "the open wrote no marker");
    unlinkSync(keyPath(w.dir)); // the key goes missing: the store still holds sealed notes
    new Store(w.db).close();
    assert.ok(existsSync(sealedMarkerPath(w.db)), "the marker went while sealed notes are there");
  } finally {
    w.done();
  }
});

test("a store with no key file and no sealed notes loses a marker left from before", () => {
  const w = folder(false);
  try {
    writeFileSync(sealedMarkerPath(w.db), "x"); // left by a `disable` that stopped before removing it
    new Store(w.db).close();
    assert.ok(!existsSync(sealedMarkerPath(w.db)), "the marker stayed on a plain store");
  } finally {
    w.done();
  }
});

test("the marker is listed in footprint.md, and uninstall --purge counts it as Monomem's own file", () => {
  const footprint = readFileSync(fileURLToPath(new URL("../../docs/footprint.md", import.meta.url)), "utf8");
  assert.match(footprint, /`state\.db\.sealed`/);
  const dir = mkdtempSync(join(tmpdir(), "om-sealed-mark-"));
  try {
    writeFileSync(join(dir, "state.db.sealed"), "x");
    assert.deepEqual(foreignEntries(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
