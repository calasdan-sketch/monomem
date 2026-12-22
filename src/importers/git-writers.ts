// Who wrote each file of a folder, from git's own history: `monomem import --dir <folder> --writer-from git`.
// One read-only `git log` (execFile, no shell) with everything a repository's config could use to start a program or reach the
// network switched off: hooks, fsmonitor, signature checks, external diffs, and every transport (a partial clone would fetch;
// GIT_ALLOW_PROTOCOL outranks what the repository's config allows). The names are claims: anyone can commit under any name.
import { execFile } from "node:child_process";
import { ValidationError } from "../errors.js";
import { claimOf, nameOnly, type WriterClaim } from "../sync/writers.js";

export interface GitFile {
  claim: WriterClaim;
  /** When the oldest and the newest commit of the file were written (ISO). */
  created?: string;
  updated?: string;
}
export interface GitWriters {
  /** Path relative to the folder ("/" separators, NFC) -> who wrote it, and when. */
  files: Map<string, GitFile>;
  /** Not the whole history is here (a shallow clone), so the oldest commit stands for everything before it. */
  shallow: boolean;
}

const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=", "-c", "log.showSignature=false", "-c", "safe.bareRepository=explicit", "--no-pager"];
const SAFE_ENV = { GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
const LOG_MAX_BYTES = 256 * 1024 * 1024;
/** Bounds on a hostile history: people named by one commit and kept for one file. Co-authors cannot crowd out the authors. */
const MAX_PEOPLE_PER_COMMIT = 20;
const MAX_CO_AUTHORS_PER_FILE = 50;
const MAX_AUTHORS_PER_FILE = 1000;

function git(cwd: string, args: string[], timeout: number): Promise<string> {
  return new Promise((done, fail) => {
    execFile("git", [...SAFE, ...args], { cwd, timeout, windowsHide: true, maxBuffer: LOG_MAX_BYTES, env: { ...process.env, ...SAFE_ENV } }, (err, out, stderr) => {
      if (!err) return done(String(out));
      const e = err as NodeJS.ErrnoException & { killed?: boolean };
      if (e.code === "ENOENT") return fail(new ValidationError("--writer-from git needs git, and git is not installed (or not on PATH)"));
      if (e.killed) return fail(new ValidationError("--writer-from git: git took too long to answer"));
      fail(new ValidationError(`--writer-from git: ${String(stderr).trim().split("\n")[0].slice(0, 300) || e.message}`));
    });
  });
}

/** One spelling for a path, whichever way the file system (macOS) or git stores its accents. */
export const gitPathKey = (rel: string): string => rel.normalize("NFC");
const isoDate = (s: string): string | undefined => {
  const t = Date.parse(s);
  return Number.isNaN(t) || t <= 0 || t > Date.now() ? undefined : new Date(t).toISOString();
};

/** `wanted`: the folder's files (gitPathKey); names are collected for these only. */
export async function gitWriters(dir: string, wanted: ReadonlySet<string>): Promise<GitWriters> {
  const shallow = (await git(dir, ["rev-parse", "--is-shallow-repository"], 10_000)).trim() === "true";
  // Newest commit first. %x1e starts a commit, %x1f ends its author, date and co-authors; then `status NUL path NUL` per file, a
  // renamed one with both paths.
  const log = (renames: string): Promise<string> =>
    git(dir, ["log", renames, "--no-ext-diff", "--no-textconv", "--relative", "--name-status", "-z", "--format=%x1e%an%x1f%aI%x1f%(trailers:key=Co-authored-by,valueonly,separator=%x1d)%x1f", "--", "."], 120_000);
  // Telling a renamed AND edited file needs file contents, which a partial clone may not have: then only exact renames are followed.
  const text = await log("--find-renames").catch(() => log("--find-renames=100%"));
  interface Seen { last: string; first: string; people: Set<string>; created?: string; updated?: string }
  const seen = new Map<string, Seen>();
  /** An older name of a file -> the name it has now; null: before the commits read so far, that name was another file's. */
  const now = new Map<string, string | null>();
  for (const commit of text.split("\x1e").slice(1)) {
    const [author = "", date = "", co = "", list = ""] = commit.split("\x1f");
    const people = [author, ...co.split("\x1d", MAX_PEOPLE_PER_COMMIT)].map((s) => nameOnly(s.slice(0, 300))).filter(Boolean).slice(0, MAX_PEOPLE_PER_COMMIT);
    const parts = list.replace(/^\0?\n?/, "").split("\0");
    for (let i = 0; i + 1 < parts.length; ) {
      const status = parts[i++].trim();
      const from = gitPathKey(parts[i++] ?? "");
      const renamed = /^[RC]/.test(status);
      const path = renamed ? gitPathKey(parts[i++] ?? "") : from;
      const known = now.get(path);
      const current = known === undefined ? path : known;
      if (renamed) now.set(path, null);
      if (status.startsWith("R")) now.set(from, current);
      if (current === null || status === "D" || !wanted.has(current) || !people.length) continue;
      const f: Seen = seen.get(current) ?? { last: people[0], first: "", people: new Set<string>(), updated: isoDate(date) };
      f.first = people[0];
      f.created = isoDate(date) ?? f.created;
      people.forEach((p, k) => {
        if (f.people.size < (k === 0 ? MAX_AUTHORS_PER_FILE : MAX_CO_AUTHORS_PER_FILE)) f.people.add(p);
      });
      seen.set(current, f);
    }
  }
  const files = new Map<string, GitFile>();
  for (const [rel, f] of seen) {
    const claim = claimOf([f.last, ...f.people], f.first);
    if (claim) files.set(rel, { claim, created: f.created, updated: f.updated });
  }
  return { files, shallow };
}
