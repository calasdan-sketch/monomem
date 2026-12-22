// Who wrote each file of a folder, from git's own history: `monomem import --dir <folder> --writer-from git`.
// One read-only `git log` (execFile, no shell) with everything a repository's config could use to start a program, read other files
// or reach the network switched off: hooks, fsmonitor, signature checks, external diffs, name maps, and every transport (a partial
// clone would fetch; GIT_ALLOW_PROTOCOL outranks what the repository's config allows). The names are claims: anyone can commit
// under any name.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { ValidationError } from "../errors.js";
import { claimOf, nameOnly, pastDate, type WriterClaim } from "../sync/writers.js";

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

const SAFE = ["core.fsmonitor=false", "core.hooksPath=", "core.attributesFile=/dev/null", "log.showSignature=false", "log.mailmap=false", "log.showRoot=true", "diff.relative=false", "safe.bareRepository=explicit"].flatMap((c) => ["-c", c]);
const SAFE_ENV = { GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
const LOG_MAX_BYTES = 256 * 1024 * 1024;
const LOG_TIMEOUT_MS = 120_000;
/** Bounds on a hostile history: people named by one commit, and co-authors kept for one file (its authors are not limited here). */
const MAX_PEOPLE_PER_COMMIT = 20;
const MAX_CO_AUTHORS_PER_FILE = 50;

/** git was stopped (time or output limit): asking for the same again would end the same way. */
class TooBig extends ValidationError {}

function git(cwd: string, args: string[], timeout: number): Promise<string> {
  return new Promise((done, fail) => {
    execFile("git", [...SAFE, "--no-pager", ...args], { cwd, timeout, windowsHide: true, maxBuffer: LOG_MAX_BYTES, env: { ...process.env, ...SAFE_ENV } }, (err, out, stderr) => {
      if (!err) return done(String(out));
      const e = err as NodeJS.ErrnoException & { killed?: boolean };
      if (e.code === "ENOENT") return fail(new ValidationError("--writer-from git needs git, and git is not installed (or not on PATH)"));
      if (e.killed || e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return fail(new TooBig("--writer-from git: this repository's history is too big to read"));
      fail(new ValidationError(`--writer-from git: ${String(stderr).trim().split("\n")[0].slice(0, 300) || e.message}`));
    });
  });
}

/** One spelling for a path, whichever way the file system (macOS) or git stores its accents. */
export const gitPathKey = (rel: string): string => rel.normalize("NFC");

interface Change { people: string[]; date?: string; path: string; from?: string; gone: boolean }

/** Every file change git knows, newest commit first, and whether the history has merges. */
async function readLog(dir: string): Promise<{ changes: Change[]; merges: boolean }> {
  const mark = randomBytes(12).toString("hex"); // an author can put anything in a name, but not this
  // Paths come from the repository's root and for the whole repository, so a file moved into the folder keeps its history.
  // -c: a merge lists the files whose text is in neither side, which whoever merged wrote.
  const log = (renames: string, ...only: string[]): Promise<string> =>
    git(dir, ["log", renames, "-c", "-O/dev/null", "--no-ext-diff", "--no-textconv", "--name-status", "-z", `--format=${mark}A%aI %P${mark}B%an${mark}C%(trailers:key=Co-authored-by,valueonly,separator=${mark}D)${mark}E`, ...only], LOG_TIMEOUT_MS);
  // Telling a renamed AND edited file needs file contents, which a partial clone may not have: then only exact renames are followed.
  const text = await log("--find-renames").catch((e: unknown) => (e instanceof TooBig ? log("--find-renames=100%", "--", ".") : log("--find-renames=100%")));
  const changes: Change[] = [];
  let merges = false;
  for (const commit of text.split(`${mark}A`).slice(1)) {
    const [head = "", author = "", co = "", list = ""] = commit.split(new RegExp(`${mark}[BCE]`));
    const [date = "", ...parents] = head.trim().split(" ");
    merges ||= parents.length > 1;
    const people = [author, ...co.split(`${mark}D`, MAX_PEOPLE_PER_COMMIT)].map((s) => nameOnly(s.slice(0, 300))).filter(Boolean).slice(0, MAX_PEOPLE_PER_COMMIT);
    const parts = list.replace(/^[\0\n]+/, "").split("\0");
    for (let i = 0; i + 1 < parts.length; ) {
      const status = parts[i++].trim();
      const first = gitPathKey(parts[i++] ?? "");
      const two = /^[RC]\d*$/.test(status); // two paths: the old and the new one. A merge's status has a letter per parent and one path.
      changes.push({ people, date: pastDate(date), path: two ? gitPathKey(parts[i++] ?? "") : first, ...(status.startsWith("R") && two ? { from: first } : {}), gone: status === "D" });
    }
  }
  return { changes, merges };
}

/** `wanted`: the folder's files (gitPathKey); names are collected for these only. */
export async function gitWriters(dir: string, wanted: ReadonlySet<string>): Promise<GitWriters> {
  // One git process for both answers. Two at once left one still running in the folder when the other refused ("not a git
  // repository"), and on Windows a folder a program is still running in cannot be removed or renamed.
  const head = await git(dir, ["rev-parse", "--is-shallow-repository", "--show-prefix"], 10_000);
  const cut = head.indexOf("\n");
  const shallow = head.slice(0, cut);
  const inFolder = gitPathKey(head.slice(cut + 1).replace(/\r?\n$/, ""));
  const { changes, merges } = await readLog(dir);
  const files = new Map<string, GitFile>();
  for (const [path, own] of (merges ? byName : byTime)(changes, new Set([...wanted].map((w) => inFolder + w)))) {
    const co = new Set<string>();
    const authors = new Set<string>();
    for (const c of own.all) {
      if (c.people[0]) authors.add(c.people[0]);
      for (const p of c.people.slice(1)) if (co.size < MAX_CO_AUTHORS_PER_FILE) co.add(p);
    }
    const claim = claimOf([own.last.people[0] ?? "", ...authors, ...co], own.first.people[0]);
    if (claim) files.set(path.slice(inFolder.length), { claim, created: own.first.date, updated: own.last.date });
  }
  return { files, shallow: shallow.trim() === "true" };
}

interface History { all: Change[]; last: Change; first: Change }

/**
 * A history with no merges is one line, so each name means one file at each moment: a file under a name that another file had
 * before does not get that file's writers.
 */
function byTime(changes: readonly Change[], wanted: ReadonlySet<string>): Map<string, History> {
  const out = new Map<string, History & { closed?: boolean }>();
  /** An older name of a file -> the name it has now; null: before the commits read so far, that name was another file's. */
  const now = new Map<string, string | null>();
  for (const c of changes) {
    const known = now.get(c.path);
    const current = known === undefined ? c.path : known;
    if (c.from !== undefined) {
      now.set(c.path, null);
      now.set(c.from, current);
    }
    if (current === null || !wanted.has(current)) continue;
    const h = out.get(current);
    if (c.gone) {
      if (h) h.closed = true; // deleted and added again: whoever wrote it before is still named, but did not start this file
    } else if (!h) out.set(current, { all: [c], last: c, first: c });
    else {
      h.all.push(c);
      if (!h.closed) h.first = c;
    }
  }
  return out;
}

/**
 * With merges, commits of two branches come mixed, and a name can stand for two files at once. Then everyone who changed any name
 * the file ever had counts: a name too many can only hide a note, a name too few would hide who wrote it.
 */
function byName(changes: readonly Change[], wanted: ReadonlySet<string>): Map<string, History> {
  const at = new Map<string, number[]>();
  const olderNames = new Map<string, Set<string>>();
  changes.forEach((c, i) => {
    if (!c.gone) (at.get(c.path) ?? at.set(c.path, []).get(c.path)!).push(i);
    if (c.from !== undefined) (olderNames.get(c.path) ?? olderNames.set(c.path, new Set()).get(c.path)!).add(c.from);
  });
  const out = new Map<string, History>();
  for (const w of wanted) {
    const names = new Set([w]);
    for (const n of names) for (const o of olderNames.get(n) ?? []) names.add(o); // a Set is walked on while it grows
    const all = [...new Set([...names].flatMap((n) => at.get(n) ?? []))].sort((a, b) => a - b).map((i) => changes[i]);
    if (all.length) out.set(w, { all, last: changes[at.get(w)?.[0] ?? -1] ?? all[0], first: all[all.length - 1] });
  }
  return out;
}
