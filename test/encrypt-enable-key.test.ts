// 1.14.0 review, MEDIUM: `monomem encrypt enable` made a new key before it opened the store. After an interrupted
// `encrypt disable` (the key left at .key.disabling-<pid of a process that is gone>) the new key went in its place, and the
// notes sealed with the old one could no longer be opened; a key file linked to a drive that is not connected was replaced
// by a new plain key file the same way. Now the store is opened first (that puts a stranded key back), a store that holds
// sealed notes and has no key file gets no new key, and a link that points nowhere is "cannot be read", not "no key".
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureKey, keyPath } from "../src/crypto.js";
import { Store } from "../src/store.js";
import { stoppedPid } from "./key-busy.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const run = (dir: string, args: string[]) =>
  spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...process.env, MONOMEM_HOME: dir, ONEMEMORY_HOME: dir, HOME: dir, MONOMEM_DB_PATH: join(dir, "state.db") }, encoding: "utf8" });

/** A store in a new folder with one note sealed with a fake, throwaway key. */
function sealedStore(): { dir: string; db: string; key: Buffer; id: number } {
  const dir = mkdtempSync(join(tmpdir(), "om-enc-enable-"));
  const db = join(dir, "state.db");
  const key = ensureKey(dir);
  const s = new Store(db);
  const id = s.create({ namespace: "work", title: "t", body: "sealed body" }).id;
  s.close();
  return { dir, db, key, id };
}

test("encrypt enable after an interrupted disable puts the stranded key back and makes no new key", () => {
  const w = sealedStore();
  try {
    const gone = stoppedPid(); // a process that has exited: its aside key is a leftover
    renameSync(keyPath(w.dir), `${keyPath(w.dir)}.disabling-${gone}`);
    const r = run(w.dir, ["encrypt", "enable"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.ok(readFileSync(keyPath(w.dir)).equals(w.key), "a new key was made instead of putting the stranded one back");
    const s = new Store(w.db);
    try {
      assert.equal(s.read(w.id)?.body, "sealed body");
    } finally {
      s.close();
    }
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("encrypt enable on a store with sealed notes and no key file makes no key and says why", () => {
  const w = sealedStore();
  try {
    unlinkSync(keyPath(w.dir));
    const r = run(w.dir, ["encrypt", "enable"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, /sealed already, but there is no key file .*A new key could not open them, so none was made\. Nothing was changed/);
    assert.ok(!existsSync(keyPath(w.dir)), "a new key was made");
  } finally {
    rmSync(w.dir, { recursive: true, force: true });
  }
});

test("encrypt enable with the key file linked to a drive that is not connected: stops, the link stays, no new key", (t) => {
  const root = mkdtempSync(join(tmpdir(), "om-enc-enable-"));
  try {
    const drive = join(root, "drive");
    const data = join(root, "data");
    ensureKey(drive); // the real key (fake, throwaway), on the "drive"
    try {
      ensureKey(data); // make the data folder
      unlinkSync(keyPath(data));
      symlinkSync(keyPath(drive), keyPath(data));
    } catch {
      return void t.skip("this system does not let the test make a symbolic link");
    }
    const s = new Store(join(data, "state.db"));
    s.create({ namespace: "work", title: "t", body: "sealed body" });
    s.close();
    renameSync(drive, drive + "-unmounted"); // the drive is gone
    const r = run(data, ["encrypt", "enable"]);
    assert.notEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /a link to a file that is not there/);
    assert.ok(lstatSync(keyPath(data)).isSymbolicLink(), "the link was replaced by a new key file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
