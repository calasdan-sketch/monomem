// 1.14.0 review: a key file that is there but cannot be read, seen by the backup, the safety report and doctor. Each took
// it for "no key": a backup said "encryption was off" and left the key out even with --include-key; the safety report said
// the bodies were plain text; doctor said the key was missing and told the person to restore it from a backup (which could
// put an old key in place of the one that opens the notes).
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ensureKey, keyPath } from "../src/crypto.js";
import { Store } from "../src/store.js";
import { backupStore } from "../src/backup.js";
import { safetyChecks } from "../src/safety-report.js";
import { keyBusy } from "./key-busy.js";

const WORD = "quillomarvendite";

/** An encrypted store (a fake, throwaway key) in a new folder with one sealed note; removed after `fn`. */
async function withSealed(fn: (w: { dir: string; db: string; kp: string; store: Store; id: number }) => unknown): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "om-key-callers-"));
  const db = join(dir, "state.db");
  ensureKey(dir);
  const store = new Store(db);
  try {
    const id = store.create({ namespace: "work", title: "port note", body: `staging listens on ${WORD}` }).id;
    await fn({ dir, db, kp: keyPath(dir), store, id });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const denied = () => "EACCES"; // a lasting failure: fails at once, no waiting

// ---- backup ----------------------------------------------------------------------------------------------------------

test("backup --include-key while the key file cannot be read: no backup is made, none is left half-made, and it says why", () =>
  withSealed(({ db, kp, store, dir }) => {
    const out = join(dir, "bk");
    assert.throws(() => keyBusy(kp, denied, () => backupStore(store, db, out, { includeKey: true })), /No backup was made: --include-key was given, but the key could not be copied\..*cannot be read \(EACCES\)/);
    assert.ok(!existsSync(join(out, "state.db")), "a backup without the key that was asked for was left behind");
  }));

test("backup while the key file cannot be read, without --include-key: the key is left out as always, never \"encryption was off\"", () =>
  withSealed(({ db, kp, store, dir }) => {
    const r = keyBusy(kp, denied, () => backupStore(store, db, join(dir, "bk"), {}));
    assert.equal(r.keyLeftOut, kp);
    const readme = readFileSync(join(dir, "bk", "README.txt"), "utf8");
    assert.doesNotMatch(readme, /encryption was off/);
    assert.match(readme, /The notes are encrypted and the key is NOT in this folder/);
  }));

test("a backup of sealed notes with no key file says the key is missing, never \"encryption was off\"", () =>
  withSealed(({ db, kp, store, dir }) => {
    unlinkSync(kp);
    const r = backupStore(store, db, join(dir, "bk"), {});
    assert.equal(r.keyMissing, kp);
    const readme = readFileSync(join(dir, "bk", "README.txt"), "utf8");
    assert.doesNotMatch(readme, /encryption was off/);
    assert.match(readme, /The notes are encrypted, but there was NO key file/);
  }));

// ---- safety report and doctor ----------------------------------------------------------------------------------------

test("the safety report says the key file cannot be read, not that the bodies are plain text", () =>
  withSealed(async ({ db, kp, store, dir }) => {
    const checks = await keyBusy(kp, denied, () => safetyChecks({ store, dbPath: db, dataDir: dir, bindHost: "127.0.0.1", tokens: [], version: "1", node: "22", platform: process.platform }));
    const enc = checks.find((c) => c.name === "Encryption at rest")!;
    assert.equal(enc.status, "Warn");
    assert.match(enc.detail, /there but cannot be read \(EACCES\)/);
    assert.doesNotMatch(enc.detail, /plain text/);
  }));

test("doctor: a key file that cannot be read is not \"missing\", and doctor never says to restore it from a backup", () =>
  withSealed(({ dir, kp }) => {
    // The fault is made in the doctor's own process, for the looks of its database check only: the store opens as usual.
    const preload = join(dir, "unreadable-key.mjs");
    writeFileSync(
      preload,
      `import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module";
const p = ${JSON.stringify(kp)}; const real = { statSync: fs.statSync, existsSync: fs.existsSync, readFileSync: fs.readFileSync };
const fault = (q) => { if (String(q) !== p) return false; const l = Error.stackTraceLimit; Error.stackTraceLimit = 50; try { const st = new Error().stack; return /databaseCheck/.test(st) && !/new Store/.test(st); } finally { Error.stackTraceLimit = l; } };
const err = () => Object.assign(new Error("EACCES: injected"), { code: "EACCES" });
Object.assign(fs, { statSync: (q, ...a) => { if (fault(q)) throw err(); return real.statSync(q, ...a); }, existsSync: (q) => (fault(q) ? false : real.existsSync(q)), readFileSync: (q, ...a) => { if (fault(q)) throw err(); return real.readFileSync(q, ...a); } });
syncBuiltinESMExports();\n`
    );
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    const r = spawnSync(process.execPath, ["--no-warnings", "--import", pathToFileURL(preload).href, cli, "doctor"], { env: { ...process.env, MONOMEM_HOME: dir, HOME: dir, MONOMEM_DB_PATH: join(dir, "state.db") }, encoding: "utf8" });
    const out = r.stdout + r.stderr;
    assert.match(out, /is there but cannot be read \(EACCES\)/, out);
    assert.doesNotMatch(out, /key is missing|Restore the key file/, out);
  }));

// ---- 1.14.0 review, round 2 ---------------------------------------------------------------------------------------------

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const cli = (dir: string, args: string[], extra: NodeJS.ProcessEnv = {}) => {
  const r = spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...process.env, MONOMEM_HOME: dir, ONEMEMORY_HOME: dir, HOME: dir, MONOMEM_DB_PATH: join(dir, "state.db"), ...extra }, encoding: "utf8" });
  return { status: r.status, out: r.stdout + r.stderr };
};

/** A store whose key file is a link to a drive that is not connected (a fake, throwaway key); null when links cannot be made here. */
function linkedToGoneDrive(): string | null {
  const root = mkdtempSync(join(tmpdir(), "om-key-reports-"));
  const drive = join(root, "drive");
  const data = join(root, "data");
  mkdirSync(data);
  ensureKey(drive);
  try {
    symlinkSync(keyPath(drive), keyPath(data));
  } catch {
    rmSync(root, { recursive: true, force: true });
    return null;
  }
  const s = new Store(join(data, "state.db"));
  s.create({ namespace: "work", title: "t", body: "sealed body" });
  s.close();
  renameSync(drive, drive + "-unmounted");
  return data;
}

// LOW: a key link that points nowhere stopped `check` as "a database problem", with no way out for the key.
for (const args of [["check"], ["doctor"], ["encrypt", "status"]]) {
  test(`monomem ${args.join(" ")} with the key file linked to a drive that is not connected: the key's state and the way out, not a database problem`, (t) => {
    const data = linkedToGoneDrive();
    if (!data) return void t.skip("this system does not let the test make a symbolic link");
    try {
      const r = cli(data, args);
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.out, /is a link to a file that is not there/, r.out);
      assert.match(r.out, /Connect the drive it is on/, r.out);
      assert.match(r.out, /monomem backup restore/, r.out); // what to do if the key is truly lost
      assert.doesNotMatch(r.out, /database problem|encrypt enable/, r.out);
      if (args[0] === "encrypt") assert.match(r.out, /^encryption: on, but the encryption key file/m, r.out);
    } finally {
      rmSync(join(data, ".."), { recursive: true, force: true });
    }
  });
}

test("MONOMEM_KEY_FILE points at a file that is not there, and the store has sealed notes: encrypt status and doctor say so", () => {
  const dir = mkdtempSync(join(tmpdir(), "om-key-reports-"));
  const kp = join(dir, "usb", "monomem.key");
  const before = process.env.MONOMEM_KEY_FILE;
  process.env.MONOMEM_KEY_FILE = kp;
  try {
    ensureKey(dir);
    const s = new Store(join(dir, "state.db"));
    s.create({ namespace: "work", title: "t", body: "sealed body" });
    s.close();
    unlinkSync(kp); // the drive it was on is not connected
    for (const args of [["encrypt", "status"], ["doctor"]]) {
      const r = cli(dir, args, { MONOMEM_KEY_FILE: kp });
      assert.match(r.out, /MONOMEM_KEY_FILE points (?:at .*monomem\.key, and there is no file there|there, and there is no file there)/, r.out);
      assert.match(r.out, /connect it/, r.out);
    }
  } finally {
    if (before === undefined) delete process.env.MONOMEM_KEY_FILE;
    else process.env.MONOMEM_KEY_FILE = before;
    rmSync(dir, { recursive: true, force: true });
  }
});
