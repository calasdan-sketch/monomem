// 1.14.0 review, HIGH: `monomem sync --git <repo> --encrypt` without --key-file reuses the at-rest key (.key). The sync
// looked at that file twice with existsSync, which says "no file" on any error. Busy at the second look, with a vault still
// empty, the sync made a NEW key and renamed it over .key: every sealed note was lost for good. Busy at the first look, the
// repository got sealed with a second key (.sync-key). A folder sync could write a new key over .sync-key the same way.
// Now a key file that cannot be read stops the sync, a new key never replaces a file that is there, and the sync never
// makes the at-rest key at all.
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureKey, keyPath } from "../src/crypto.js";
import { Store } from "../src/store.js";
import { mergeVault, runGitSync } from "../src/sync-git.js";
import { runFolderSync } from "../src/sync/device.js";
import { keyBusy } from "./key-busy.js";

const haveGit = spawnSync("git", ["--version"]).status === 0;
const GITENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } as NodeJS.ProcessEnv;

/** A data folder with an encrypted store (a fake, throwaway key) and one sealed note, and an empty git repository. */
function world() {
  const root = mkdtempSync(join(tmpdir(), "om-sync-key-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir);
  const db = join(dataDir, "state.db");
  const repo = join(root, "repo");
  mkdirSync(repo);
  if (haveGit) spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo, env: GITENV });
  const key = ensureKey(dataDir);
  const s = new Store(db);
  const id = s.create({ namespace: "work", title: "t", body: "sealed body" }).id;
  s.close();
  return { root, dataDir, db, repo, key, id, done: () => rmSync(root, { recursive: true, force: true }) };
}

function lines() {
  const out: string[] = [];
  return { out, io: { out: (l: string) => void out.push(l), err: (l: string) => void out.push(l), interactive: false, ask: async () => "" } };
}

/** True for a look made from inside `fn` (a function name in the stack), so one call site can be made to fail. */
function from(fn: string): () => boolean {
  return () => {
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = 50;
    try {
      return new RegExp(`\\bat (?:\\S+\\.)?${fn} `).test(new Error().stack ?? "");
    } finally {
      Error.stackTraceLimit = limit;
    }
  };
}

function noteStillOpens(w: ReturnType<typeof world>): void {
  const s = new Store(w.db);
  try {
    assert.equal(s.read(w.id)?.body, "sealed body");
  } finally {
    s.close();
  }
}

test("git sync: the at-rest key cannot be read when the sync reads it: the sync stops and no new key is written over it", { skip: !haveGit }, async () => {
  const w = world();
  try {
    const { out, io } = lines();
    const code = await keyBusy(keyPath(w.dataDir), from("readKey"), () =>
      runGitSync(io as never, { repo: w.repo, encrypt: true, dryRun: false, noPush: true, yes: true, dataDir: w.dataDir, dbPath: w.db, env: GITENV })
    );
    assert.equal(code, 1, out.join("\n"));
    assert.match(out.join("\n"), /Stopped: .*cannot be read \(EBUSY\)/);
    assert.ok(!out.some((l) => /Created a new key/.test(l)), out.join("\n"));
    assert.ok(readFileSync(keyPath(w.dataDir)).equals(w.key), "the at-rest key was replaced");
    noteStillOpens(w);
  } finally {
    w.done();
  }
});

test("git sync: the at-rest key cannot be read when the sync picks its key: it stops; the repository is not sealed with a second key", { skip: !haveGit }, async () => {
  const w = world();
  try {
    const { out, io } = lines();
    const code = await keyBusy(keyPath(w.dataDir), from("syncKeyPath"), () =>
      runGitSync(io as never, { repo: w.repo, encrypt: true, dryRun: false, noPush: true, yes: true, dataDir: w.dataDir, dbPath: w.db, env: GITENV })
    );
    assert.equal(code, 1, out.join("\n"));
    assert.ok(!existsSync(join(w.dataDir, ".sync-key")), "a second key (.sync-key) was made");
    assert.ok(readFileSync(keyPath(w.dataDir)).equals(w.key), "the at-rest key was replaced");
  } finally {
    w.done();
  }
});

test("a sync never makes the database's own key: there is none at the at-rest path, so it stops and makes nothing", async () => {
  const w = world();
  try {
    rmSync(keyPath(w.dataDir)); // the at-rest key went missing a moment ago (or the person pointed --key-file at it)
    const vault = join(w.root, "vault");
    const { io } = lines();
    await assert.rejects(
      mergeVault(io as never, { vault, encrypt: true, key: null, keyFile: keyPath(w.dataDir), dataDir: w.dataDir, dbPath: w.db, seenFor: vault, now: () => new Date() }),
      /Sync never makes that key/
    );
    assert.ok(!existsSync(keyPath(w.dataDir)), "the sync made a new at-rest key");
  } finally {
    w.done();
  }
});

test("a sync key that another process made after the sync looked is used, never replaced", async () => {
  const w = world();
  try {
    const keyFile = join(w.dataDir, ".sync-key");
    const other = randomBytes(32); // a fake, throwaway key that appeared since the sync looked
    writeFileSync(keyFile, other, { mode: 0o600 });
    const vault = join(w.root, "vault");
    const { out, io } = lines();
    const key = await mergeVault(io as never, { vault, encrypt: true, key: null, keyFile, dataDir: w.dataDir, dbPath: w.db, seenFor: vault, now: () => new Date() });
    assert.ok(key?.equals(other), "the sync used another key than the one in the file");
    assert.ok(readFileSync(keyFile).equals(other), "the sync key file was replaced");
    assert.ok(!out.some((l) => /Created a new key/.test(l)), out.join("\n"));
    assert.deepEqual(readdirSync(w.dataDir).filter((f) => f.includes(".tmp-")), [], "a temp key file was left behind");
  } finally {
    w.done();
  }
});

test("folder sync: its key cannot be read when the sync reads it: the sync stops and the key file is kept", async () => {
  const w = world();
  try {
    const keyFile = join(w.dataDir, ".sync-key");
    const mine = randomBytes(32);
    writeFileSync(keyFile, mine, { mode: 0o600 });
    const folder = join(w.root, "shared");
    mkdirSync(folder);
    const { out, io } = lines();
    const code = await keyBusy(keyFile, from("readKey"), () => runFolderSync(io as never, { folder, keyFile, dataDir: w.dataDir, dbPath: w.db, env: GITENV }));
    assert.equal(code, 1, out.join("\n"));
    assert.ok(readFileSync(keyFile).equals(mine), "the folder-sync key was replaced");
    assert.ok(!out.some((l) => /Created a new key/.test(l)), out.join("\n"));
  } finally {
    w.done();
  }
});
