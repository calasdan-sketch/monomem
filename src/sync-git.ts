// `monomem sync --git <repo>`: keep your memory in step across your own computers with a git repository YOU own.
//
// There is no Monomem server in this. It is the existing Markdown export/import (docs/file-sync.md) with git doing the
// carrying: fetch, merge what other computers pushed, three-way merge the files into the local database, write the
// result back out, commit, push. Use a PRIVATE repository. With --encrypt every note file is sealed (AES-256-GCM, the
// same primitives as at-rest encryption) before it is committed, and the repository then holds only opaque names and
// ciphertext; the key stays in a file on your computers and is never written inside the repository.

import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { tmpdir } from "node:os";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path, { dirname, join, relative, resolve, sep } from "node:path";
import { createKeyFile, decrypt, encrypt, encryptionEnabled, keyPath, readKeyFile, statKeyFile } from "./crypto.js";

export const VAULT_PLAIN = "monomem";
export const VAULT_ENC = "monomem-enc";
const KEY_BYTES = 32;

export interface GitSyncIO {
  out(line: string): void;
  err(line: string): void;
  ask(prompt: string): Promise<string>;
  interactive: boolean;
}

export interface GitSyncOptions {
  repo: string;
  remote?: string;
  encrypt: boolean;
  keyFile?: string;
  dryRun: boolean;
  noPush: boolean;
  yes: boolean;
  dataDir: string;
  dbPath: string;
  env: NodeJS.ProcessEnv;
  now?: () => Date;
}

export class SyncStop extends Error {}

const URL_USERINFO = /(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@'"]{1,200}@/gi;

/** Hide the user:password@ (or token@) part of any address in text that is about to be printed. */
export function scrubUrls(text: string): string {
  return text.replace(URL_USERINFO, "$1***@");
}

/** A remote address with a password or token inside it would be saved in .git/config and echoed by git errors. */
export function addressHasSecret(url: string): boolean {
  const m = /^([a-z][a-z0-9+.-]{0,20}):\/\/([^\s/@]{1,200})@/i.exec(url.trim());
  if (!m) return false;
  return /^(https?|ftps?)$/i.test(m[1]) || m[2].includes(":");
}

function git(repo: string, args: string[], env: NodeJS.ProcessEnv, input?: string): { ok: boolean; out: string; err: string; code: number | null } {
  const r = spawnSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    input,
    // Never wait for a password prompt: a script must fail, not hang.
    env: { ...env, GIT_TERMINAL_PROMPT: "0", GIT_SSH_COMMAND: env.GIT_SSH_COMMAND ?? "ssh -o BatchMode=yes", LC_ALL: "C" },
    timeout: 120_000,
  });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), code: r.status };
}

function mustGit(repo: string, args: string[], env: NodeJS.ProcessEnv, what: string): string {
  const r = git(repo, args, env);
  if (!r.ok) throw new SyncStop(`${what} failed: ${scrubUrls(r.err) || r.out || `git exited with ${r.code}`}`);
  return r.out;
}

// ---- key ---------------------------------------------------------------------------------------------------------------------

export function syncKeyPath(opts: Pick<GitSyncOptions, "keyFile" | "dataDir" | "env">): string {
  if (opts.keyFile) return resolve(opts.keyFile);
  if (opts.env.MONOMEM_SYNC_KEY_FILE?.trim()) return resolve(opts.env.MONOMEM_SYNC_KEY_FILE.trim());
  // Reuse the at-rest key when that is on, so there is one key to look after; otherwise a key of its own. A key file that
  // is there but cannot be read stops the sync (statKeyFile throws): read as "no key", the repository got sealed with a
  // second key.
  const rest = keyPath(opts.dataDir);
  return statKeyFile(rest) ? rest : join(opts.dataDir, ".sync-key");
}

/** The sync key, or null when there is no file. One that is there but cannot be read throws: it is never "no key". */
export function readKey(p: string): Buffer | null {
  const raw = readKeyFile(p);
  if (raw && raw.length !== KEY_BYTES) throw new SyncStop(`the key file ${p} is ${raw.length} bytes; it must be ${KEY_BYTES}. Restore it from your other computer.`);
  return raw;
}

/** The same file, by its real path (links resolved; letter case ignored on Windows). */
function samePath(a: string, b: string): boolean {
  const fold = (p: string): string => (process.platform === "win32" ? p.toLowerCase() : p);
  return fold(realPath(a)) === fold(realPath(b));
}

type PathFlavour = Pick<typeof path, "relative" | "isAbsolute" | "resolve">;

/** Pure containment test on two already-resolved paths. Segment based ("..x" is a child, ".." is not); on Windows a different drive
 * gives an absolute relative path and is refused, and the comparison ignores case (NTFS), which is also what makes C:\\ vs c:\\ agree. */
export function containedIn(flavour: PathFlavour, dir: string, file: string, ignoreCase: boolean): boolean {
  const fold = (p: string): string => (ignoreCase ? p.toLowerCase() : p);
  const rel = flavour.relative(fold(flavour.resolve(dir)), fold(flavour.resolve(file)));
  if (rel === "") return true;
  if (flavour.isAbsolute(rel)) return false;
  const first = rel.split(/[\\/]/)[0];
  return first !== "..";
}

/** Real path of `p`: links resolved with the OS's own routine (on Windows that also expands 8.3 short names such as RUNNER~1).
 * A path that does not exist yet is resolved through its nearest existing parent, so both sides are always in the same form. */
export function realPath(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...tail.reverse());
    } catch {
      const up = dirname(cur);
      if (up === cur) return abs;
      tail.push(cur.slice(up.length).replace(/^[\\/]+/, ""));
      cur = up;
    }
  }
}

/** Is `file` inside `dir` (after resolving links)? */
export function isInside(dir: string, file: string): boolean {
  return containedIn(path, realPath(dir), realPath(file), process.platform === "win32");
}

// ---- sealed files -------------------------------------------------------------------------------------------------------------

/** The file name is a keyed hash of the note path: without the key it cannot be guessed from known note names. */
export function blobName(rel: string, key: Buffer): string {
  return createHmac("sha256", key).update("monomem-git-sync-name|" + rel).digest("hex").slice(0, 32) + ".enc";
}

/** Relative paths we accept from a decrypted blob: plain Markdown inside the vault, no tricks. */
export function safeRelPath(p: unknown): string | null {
  if (typeof p !== "string" || p.length === 0 || p.length > 400) return null;
  if (p.includes("\0") || p.includes("\\") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return null;
  const parts = p.split("/");
  if (parts.length > 3 || parts.some((x) => x === "" || x === "." || x === ".." || x.startsWith("."))) return null;
  if (!/\.md$/i.test(p)) return null;
  return p;
}

/**
 * 1.5.0 (F1): `v` is a per-file version counter sealed with the text. Each computer remembers the highest `v` it synced per
 * file (seenFile), so an older sealed file replayed from git history is refused instead of rolling the note back.
 */
export function sealFile(rel: string, text: string, key: Buffer, v = 0): string {
  const name = blobName(rel, key);
  return encrypt(JSON.stringify({ p: rel, t: text, v }), key, `git-sync|${name}`) + "\n";
}

export function openFile(name: string, blob: string, key: Buffer): { rel: string; text: string; v: number } {
  const json = JSON.parse(decrypt(blob.trim(), key, `git-sync|${name}`)) as { p?: unknown; t?: unknown; v?: unknown };
  const rel = safeRelPath(json.p);
  if (!rel || typeof json.t !== "string") throw new Error("a sealed file holds an unsafe path");
  if (blobName(rel, key) !== name) throw new Error("a sealed file is stored under the wrong name");
  // A file sealed before 1.5.0 has no counter: version 0.
  const v = typeof json.v === "number" && Number.isSafeInteger(json.v) && json.v >= 0 ? json.v : 0;
  return { rel, text: json.t, v };
}

/** F1: where this computer keeps the highest version it synced per sealed file name, one record per repository. */
function seenFile(dataDir: string, repoTop: string): string {
  return join(dataDir, `sync-git-seen-${createHash("sha256").update(repoTop).digest("hex").slice(0, 16)}.json`);
}
function readSeen(path: string): Map<string, number> {
  if (!existsSync(path)) return new Map();
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    v = null;
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new SyncStop(`the sync version record ${path} is damaged, so an old sealed file could not be told from a new one. Nothing was changed. If you trust the repository, delete that file and sync again.`);
  }
  return new Map(Object.entries(v as Record<string, unknown>).filter((e): e is [string, number] => typeof e[1] === "number"));
}
function writeSeen(path: string, seen: Map<string, number>): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(Object.fromEntries([...seen].sort())), { mode: 0o600 });
  renameSync(tmp, path);
}

function listMd(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number): void => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const p = join(d, e.name);
      if (e.isDirectory() && depth < 2) walk(p, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir, 1);
  return out.sort();
}

// ---- the sync ------------------------------------------------------------------------------------------------------------------

export async function runGitSync(io: GitSyncIO, o: GitSyncOptions): Promise<number> {
  const now = o.now ?? (() => new Date());
  let repo: string;
  try {
    repo = realpathSync.native(o.repo);
  } catch {
    io.err(`Not found: ${o.repo}. Create or clone your PRIVATE git repository first, then pass its folder.`);
    return 1;
  }
  const probe = spawnSync("git", ["--version"], { encoding: "utf8" });
  if (probe.status !== 0) {
    io.err("git is not installed (or not on PATH). Install git, open a new terminal, and try again.");
    return 1;
  }
  const inside = git(repo, ["rev-parse", "--show-toplevel"], o.env);
  if (!inside.ok) {
    io.err(`${repo} is not a git repository. Run \`git init\` (or \`git clone <your private repo>\`) there first. Nothing was changed.`);
    return 1;
  }
  const top = realPath(inside.out);
  const vaultName = o.encrypt ? VAULT_ENC : VAULT_PLAIN;
  const otherName = o.encrypt ? VAULT_PLAIN : VAULT_ENC;
  const vault = join(repo, vaultName);
  try {
    // A repository you pulled from elsewhere could contain a link named like our folder that points outside it.
    for (const nm of [vaultName, otherName]) {
      const p = join(repo, nm);
      let st = null;
      try {
        st = lstatSync(p);
      } catch {
        /* not there yet */
      }
      if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new SyncStop(`${nm} in the repository is a link or not a folder; I will not follow it. Nothing was changed.`);
      if (st && !isInside(top, p)) throw new SyncStop(`${nm} in the repository points outside the repository; stopped.`);
    }
    if (existsSync(join(repo, otherName)) && readdirSync(join(repo, otherName)).length > 0) {
      throw new SyncStop(`This repository already uses ${otherName}/ (${o.encrypt ? "plain" : "sealed"} files). Mixing the two would leak or lose notes; use the same mode as before${o.encrypt ? " (drop --encrypt)" : " (add --encrypt)"}.`);
    }
    // symbolic-ref also works on a brand-new clone of an empty repository (no commit yet).
    const head = git(repo, ["symbolic-ref", "--short", "-q", "HEAD"], o.env);
    if (!head.ok || !head.out) throw new SyncStop("The repository is on a detached HEAD; check out a branch first.");
    const branch = head.out;
    const remotes = mustGit(repo, ["remote"], o.env, "listing remotes").split("\n").filter(Boolean);
    const remote = o.remote ?? remotes[0];
    if (o.remote && !remotes.includes(o.remote)) throw new SyncStop(`The repository has no remote called "${o.remote}".`);
    if (remote) {
      const u = git(repo, ["remote", "get-url", remote], o.env);
      if (u.ok && addressHasSecret(u.out)) {
        throw new SyncStop(
          `The address of remote "${remote}" has a password or token inside its address. That is saved in plain text in the repository's .git/config. ` +
            `Change it to an address without one (git remote set-url ${remote} <address>) and let your git credential helper or an SSH key do the signing in. Nothing was changed.`
        );
      }
    }
    const keyFile = o.encrypt ? syncKeyPath(o) : null;
    if (keyFile && isInside(top, keyFile)) throw new SyncStop(`The key file ${keyFile} is inside the repository. A key must never be committed; move it elsewhere (--key-file).`);

    io.out(`Git sync of ${o.dbPath}`);
    io.out(`  repository : ${repo}  (branch ${branch}, remote ${remote ?? "none: committing locally only"})`);
    io.out(`  files      : ${vaultName}/ ${o.encrypt ? "(sealed: names and text are encrypted; key stays in " + keyFile + ")" : "(PLAIN TEXT Markdown: use a private repository, or add --encrypt)"}`);
    // At-rest encryption covers the database only: a plain sync writes readable files. Say so where it matters.
    if (!o.encrypt && encryptionEnabled(o.dataDir)) io.err("  warning: your database is encrypted at rest, but these sync files are PLAIN TEXT. Add --encrypt (or use monomem sync setup, which always seals them).");
    if (!remote || o.noPush) io.out(`  push       : no (${!remote ? "no remote" : "--no-push"})`);

    if (!o.encrypt && !o.yes && !o.dryRun) {
      // The one-way door: plain notes in a repository. Ask once per run, in words.
      if (!io.interactive) throw new SyncStop("Plain-text sync commits your notes as readable files. Add --encrypt, or --yes to confirm the repository is private.");
      const a = (await io.ask("This commits your notes as readable text. Is the repository PRIVATE? Type y to continue: ")).trim().toLowerCase();
      if (a !== "y" && a !== "yes") {
        io.out("Cancelled. Nothing was changed.");
        return 0;
      }
    }

    const { Store, SCHEMA_VERSION } = await import("./store.js");
    const { importMarkdown } = await import("./sync.js");

    if (o.dryRun) {
      // Look only. Nothing is created: no data folder, no database, no upgrade of an old database.
      const have = Store.peekSchemaVersion(o.dbPath);
      let dryDir = vault;
      let cleanup: (() => void) | null = null;
      if (o.encrypt) {
        const key = keyFile ? readKey(keyFile) : null;
        dryDir = mkdtempSync(join(tmpdir(), "monomem-sync-dry-"));
        cleanup = () => rmSync(dryDir, { recursive: true, force: true });
        if (key) decryptInto(vault, dryDir, key);
      }
      try {
        if (!existsSync(dryDir) || listMd(dryDir).length === 0) io.out("  [dry run] the repository has no notes yet; the first sync would export yours.");
        else if (have === SCHEMA_VERSION) {
          const store = new Store(o.dbPath);
          try {
            const r = await importMarkdown(store, dryDir, { dryRun: true });
            const c = r.counts;
            io.out(`  [dry run] files already in the repository would bring: ${c.created} new, ${c.updated} updated, ${c.conflict} conflict(s), ${c.unchanged} unchanged.`);
          } finally {
            store.close();
          }
        } else {
          io.out(`  [dry run] the repository holds ${listMd(dryDir).length} note file(s). ${have === null ? "Your database does not exist yet" : `Your database is at an older schema (v${have})`}, so I did not open it; the real sync would ${have === null ? "create" : "upgrade (one way, after a safety copy)"} it first.`);
        }
      } finally {
        cleanup?.();
      }
      io.out("Dry run: nothing was fetched, merged, written, committed or pushed, and no database or folder was created.");
      return 0;
    }

    let key: Buffer | null = null;
    if (o.encrypt) {
      key = readKey(keyFile!);
    }

    for (let round = 1; round <= 2; round++) {
      // 1. Take in what other computers pushed.
      const ident = git(repo, ["config", "user.email"], o.env).out ? [] : ["-c", "user.name=Monomem", "-c", "user.email=monomem@localhost"];
      // Local edits to the vault folder are committed first, so a merge never trips over them.
      if (git(repo, ["status", "--porcelain", "--", vaultName], o.env).out) {
        mustGit(repo, ["add", "-A", "--", vaultName], o.env, "staging local edits");
        mustGit(repo, [...ident, "commit", "-m", "monomem: local edits before sync", "--", vaultName], o.env, "committing local edits");
      }
      if (remote) {
        mustGit(repo, ["fetch", remote], o.env, `fetching from ${remote}`);
        const has = git(repo, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${branch}`], o.env);
        if (has.ok) {
          const m = git(repo, [...ident, "merge", "--no-edit", `${remote}/${branch}`], o.env);
          if (!m.ok) {
            const conflicted = git(repo, ["diff", "--name-only", "--diff-filter=U"], o.env).out.split("\n").filter(Boolean);
            git(repo, ["merge", "--abort"], o.env);
            throw new SyncStop(
              `git could not merge ${remote}/${branch} on its own (${conflicted.length ? conflicted.slice(0, 5).join(", ") : scrubUrls(m.err).split("\n")[0]}). ` +
                `Nothing was changed in your memory. Resolve it in the repository with git, then run sync again.`
            );
          }
        }
      }
      // 2. Seal/unseal, merge into the database, write back.
      key = await mergeVault(io, { vault, encrypt: o.encrypt, key, keyFile, dataDir: o.dataDir, dbPath: o.dbPath, seenFor: top, now });
      // 3. Commit and push.
      mustGit(repo, ["add", "-A", "--", vaultName], o.env, "staging");
      const staged = git(repo, ["diff", "--cached", "--name-only", "--", vaultName], o.env).out;
      if (staged) {
        mustGit(repo, [...ident, "commit", "-m", `monomem sync ${now().toISOString()}`, "--", vaultName], o.env, "committing");
        io.out(`  committed ${staged.split("\n").length} changed file(s).`);
      } else io.out("  nothing new to commit.");
      if (remote && !o.noPush) {
        const upstream = git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], o.env).ok;
        const p = git(repo, ["push", ...(upstream ? [] : ["-u"]), remote, branch], o.env);
        if (p.ok) {
          io.out(`  pushed to ${remote}/${branch}.`);
          return 0;
        }
        if (round === 1 && /non-fast-forward|fetch first|rejected/i.test(p.err)) {
          io.out("  another computer pushed in the meantime; merging again.");
          continue;
        }
        throw new SyncStop(`pushing to ${remote} failed: ${scrubUrls(p.err).split("\n").slice(-2).join(" ")}. Your memory is safe and committed locally; fix the connection and run sync again.`);
      }
      return 0;
    }
    return 0;
  } catch (e) {
    if (e instanceof SyncStop) {
      io.err("Stopped: " + scrubUrls(e.message));
      return 1;
    }
    io.err("Stopped: " + scrubUrls((e as Error).message));
    return 1;
  }
}

interface VaultRun {
  vault: string;
  encrypt: boolean;
  key: Buffer | null;
  keyFile: string | null;
  dataDir: string;
  dbPath: string;
  /** What the replay record (F1) is kept per: the repository's or the shared folder's real path. */
  seenFor: string;
  now: () => Date;
  /** "repository" or "folder", for messages. */
  where?: string;
}

/** What an import did because another computer archived, restored or kept notes: printed by sync and by import --dir. */
export function archiveLines(ar: { archived: number; kept: number; restored: number; lines: string[] }): string[] {
  const n = (k: number, one: string): string => `${k} ${one}${k === 1 ? "" : "s"}`;
  return [
    ...(ar.archived ? [`archived ${n(ar.archived, "note")} that another computer archived (kept, not deleted).`] : []),
    ...(ar.restored ? [`brought back ${n(ar.restored, "archived note")} (restored or edited on another computer).`] : []),
    ...(ar.kept ? [`kept ${n(ar.kept, "note")} live here that another computer archived:`] : []),
    ...ar.lines.map((l) => `  ${l}`),
  ];
}

/** Step 2 of a sync (git or shared folder): unseal, three-way merge into the database, write back, seal. Returns the key. */
export async function mergeVault(io: GitSyncIO, v: VaultRun): Promise<Buffer | null> {
  const where = v.where ?? "repository";
  let key = v.key;
  if (v.encrypt && !key) {
    const sealedHere = existsSync(v.vault) ? readdirSync(v.vault).filter((f) => f.endsWith(".enc")) : [];
    if (sealedHere.length > 0) throw new SyncStop(`This ${where} already holds sealed notes, but there is no key at ${v.keyFile}. Copy the key file from the computer that created it (never through the ${where}), then run sync again.`);
    // The database's own key is made by `monomem encrypt enable` only: a new one there could not open the notes sealed
    // with the old one (it went missing a moment ago, or never was).
    if (samePath(v.keyFile!, keyPath(v.dataDir))) throw new SyncStop(`There is no key at ${v.keyFile}, which is the database's own encryption key. Sync never makes that key: a new one could not open notes sealed with the old one. Put the key back, or give the sync a key of its own with --key-file. Nothing was changed.`);
    const made = createKeyFile(v.keyFile!); // never over a key file that appeared meanwhile: that one is used
    key = made.key;
    if (made.created) io.out(`  Created a new key at ${v.keyFile}. Copy that file to your other computers (NOT into the ${where}) before syncing there; without it the sealed notes cannot be read.`);
  }
  const { Store } = await import("./store.js");
  const { importMarkdown, exportMarkdown } = await import("./sync.js");
  const { refsLeftOutLine } = await import("./store/file-refs.js");
  const { printable } = await import("./security.js");
  if (v.encrypt) mkdirSync(v.dataDir, { recursive: true, mode: 0o700 });
  const work = v.encrypt ? mkdtempSync(join(v.dataDir, ".sync-work-")) : v.vault;
  try {
    mkdirSync(work, { recursive: true });
    let before = new Map<string, string>();
    const versions = new Map<string, number>();
    const seenPath = seenFile(v.dataDir, v.seenFor);
    const seen = v.encrypt ? readSeen(seenPath) : new Map<string, number>();
    const odd: string[] = [];
    if (v.encrypt) before = decryptInto(v.vault, work, key!, { seen, versions, seenPath, odd });
    for (const f of odd) io.err(`  skipped ${f}: not a file Monomem wrote (a sync tool's conflict copy?). Nothing in it was read.`);
    const store = new Store(v.dbPath);
    try {
      const imp = await importMarkdown(store, work, {});
      const c = imp.counts;
      // exportMarkdown applies MONOMEM_EXPORT_MAX_SENSITIVITY itself. With no ceiling set, labelled notes (private ones above
      // all) leave this computer: say so once per run.
      if (!(process.env.MONOMEM_EXPORT_MAX_SENSITIVITY ?? "").trim() && store.hasPrivateNotes()) {
        io.err("  warning: some notes are labelled private and MONOMEM_EXPORT_MAX_SENSITIVITY is not set, so they will be pushed. Set it to internal (or public) to keep them out.");
      }
      const exp = exportMarkdown(store, work, {});
      io.out(`  merged: ${c.created} new, ${c.updated} updated, ${c.unchanged} unchanged, ${c.conflict} conflict(s), ${c.rejected} rejected; wrote ${exp.written} file(s), removed ${exp.removed}.`);
      if (c.conflict > 0) {
        const keep = join(v.dataDir, "sync-conflicts", v.now().toISOString().replace(/[:.]/g, "-"));
        if (existsSync(join(work, ".conflicts"))) {
          mkdirSync(keep, { recursive: true, mode: 0o700 });
          copyTree(join(work, ".conflicts"), keep);
          io.out(`  ${c.conflict} note(s) were edited on two computers; the losing text is saved in ${keep}`);
        }
      }
      if (imp.disputes > 0) io.out(`  ${imp.disputes} of them: the newer text is live and the other one is held for you to pick (monomem review).`);
      for (const l of archiveLines(imp.archive)) io.out(`  ${l}`);
      if (imp.foreignHeld > 0) io.out(`  ${imp.foreignHeld} note(s) from other machines held for review (monomem review held list).`);
      const refsLine = refsLeftOutLine(imp.refsLeftOut, printable);
      if (refsLine) io.out(`  ${refsLine}`);
      if (c.rejected > 0) io.err(`  ${c.rejected} file(s) were rejected (see \`monomem import --dir\` for details).`);
    } finally {
      store.close();
    }
    if (v.encrypt) {
      writeSealed(v.vault, work, key!, before, versions, seen);
      writeSeen(seenPath, seen);
    }
  } finally {
    if (v.encrypt) rmSync(work, { recursive: true, force: true });
  }
  return key;
}

/** A sealed note file is named by blobName: 32 hex + .enc. Anything else (a sync tool's conflict copy) is skipped, unread. */
const BLOB_NAME = /^[0-9a-f]{32}\.enc$/;
/** A sealed computer label: `.machines/<store id>.txt` in the work folder, `<keyed hash>.mach` in the vault. A 1.5 peer
 * reads only `.enc` files, so it ignores (and never removes) these. */
const MACHINE_REL = /^\.machines\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.txt$/i;
const machineBlob = (rel: string, key: Buffer): string => createHmac("sha256", key).update("monomem-git-sync-machine|" + rel).digest("hex").slice(0, 32) + ".mach";

/** Decrypt every sealed file into `work`; returns relative path -> text as found. Any bad note file stops everything. */
function decryptInto(vault: string, work: string, key: Buffer, check?: { seen: Map<string, number>; versions: Map<string, number>; seenPath: string; odd?: string[] }): Map<string, string> {
  const seen = new Map<string, string>();
  if (!existsSync(vault)) return seen;
  for (const de of readdirSync(vault, { withFileTypes: true })) {
    const f = de.name;
    if (!de.isFile()) continue; // links and folders are never followed
    if (f.endsWith(".mach")) {
      // A computer label is cosmetic: one that does not open is skipped, never a reason to stop.
      try {
        const j = JSON.parse(decrypt(readFileSync(join(vault, f), "utf8").trim(), key, `git-sync-machine|${f}`)) as { p?: unknown; t?: unknown };
        if (typeof j.p === "string" && MACHINE_REL.test(j.p) && typeof j.t === "string" && machineBlob(j.p, key) === f) {
          mkdirSync(join(work, ".machines"), { recursive: true });
          writeFileSync(join(work, ...j.p.split("/")), j.t.slice(0, 200));
          seen.set(j.p, j.t.slice(0, 200));
        }
      } catch {
        check?.odd?.push(f);
      }
      continue;
    }
    if (!f.endsWith(".enc")) continue;
    if (!BLOB_NAME.test(f)) {
      check?.odd?.push(f);
      continue;
    }
    let opened: { rel: string; text: string; v: number };
    try {
      opened = openFile(f, readFileSync(join(vault, f), "utf8"), key);
    } catch (e) {
      throw new SyncStop(`could not open the sealed file ${f}: ${(e as Error).message}. Is this the right key? Nothing was changed.`);
    }
    const had = check?.seen.get(f) ?? 0;
    if (check && opened.v < had) {
      throw new SyncStop(
        `the sealed file ${f} is older than one this computer already synced (version ${opened.v}, already had ${had}): someone replayed or rewound the repository's history. ` +
          `Nothing was changed. If you reset the repository on purpose, delete ${check.seenPath} and sync again.`
      );
    }
    check?.versions.set(opened.rel, opened.v);
    const dest = join(work, ...opened.rel.split("/"));
    if (!isInside(work, dest)) throw new SyncStop(`a sealed file points outside the work folder; stopped.`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, opened.text);
    seen.set(opened.rel, opened.text);
  }
  return seen;
}

/** Write sealed files for what changed (unchanged text keeps its old bytes, so git sees no change) and remove vanished ones. */
function writeSealed(vault: string, work: string, key: Buffer, before: Map<string, string>, versions: Map<string, number>, seen: Map<string, number>): void {
  mkdirSync(vault, { recursive: true });
  const now = new Set<string>();
  for (const rel of listMd(work)) {
    now.add(rel);
    const name = blobName(rel, key);
    const text = readFileSync(join(work, ...rel.split("/")), "utf8");
    const had = Math.max(versions.get(rel) ?? 0, seen.get(name) ?? 0);
    if (before.get(rel) === text && existsSync(join(vault, name))) {
      seen.set(name, had);
      continue;
    }
    writeFileSync(join(vault, name), sealFile(rel, text, key, had + 1));
    seen.set(name, had + 1); // F1: a removed file keeps its high-water mark, so it can't be replayed back either
  }
  let labels: string[] = [];
  try {
    labels = readdirSync(join(work, ".machines")).map((f) => `.machines/${f}`).filter((r) => MACHINE_REL.test(r));
  } catch {
    /* none */
  }
  for (const rel of labels) {
    const text = readFileSync(join(work, ...rel.split("/")), "utf8").slice(0, 200);
    const name = machineBlob(rel, key);
    if (before.get(rel) === text && existsSync(join(vault, name))) continue;
    writeFileSync(join(vault, name), encrypt(JSON.stringify({ p: rel, t: text }), key, `git-sync-machine|${name}`) + "\n");
  }
  for (const rel of before.keys()) if (!now.has(rel) && !MACHINE_REL.test(rel)) rmSync(join(vault, blobName(rel, key)), { force: true });
}

function copyTree(from: string, to: string): void {
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const s = join(from, e.name);
    const d = join(to, e.name);
    if (e.isDirectory()) {
      mkdirSync(d, { recursive: true });
      copyTree(s, d);
    } else if (e.isFile()) writeFileSync(d, readFileSync(s));
  }
}
