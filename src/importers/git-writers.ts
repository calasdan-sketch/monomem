// Who committed each file of a folder, from git's own history: `monomem import --dir <folder> --writer-from git`.
// One read-only `git log` (execFile, no shell) with everything a repository's config could use to start a program or reach the
// network switched off: hooks, fsmonitor, signature checks, external diffs, and every transport (a partial clone would fetch).
// The names are claims: anyone can commit under any name.
import { execFile } from "node:child_process";
import { ValidationError } from "../errors.js";
import { claimOf, type WriterClaim } from "../sync/writers.js";

export interface GitWriters {
  /** Path relative to the folder ("/" separators, NFC) -> who committed it. */
  files: Map<string, WriterClaim>;
  /** Not the whole history is here (a shallow clone), so the oldest commit stands for everything before it. */
  shallow: boolean;
}

const SAFE = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=", "-c", "protocol.allow=never", "-c", "log.showSignature=false", "--no-pager"];
const LOG_MAX_BYTES = 256 * 1024 * 1024;

function git(cwd: string, args: string[], timeout: number): Promise<string> {
  return new Promise((done, fail) => {
    execFile(
      "git",
      [...SAFE, ...args],
      { cwd, timeout, windowsHide: true, maxBuffer: LOG_MAX_BYTES, env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } },
      (err, out, stderr) => {
        if (!err) return done(String(out));
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        if (e.code === "ENOENT") return fail(new ValidationError("--writer-from git needs git, and git is not installed (or not on PATH)"));
        if (e.killed) return fail(new ValidationError("--writer-from git: git took too long to answer"));
        fail(new ValidationError(`--writer-from git: ${String(stderr).trim().split("\n")[0].slice(0, 300) || e.message}`));
      }
    );
  });
}

/** "Name <mail>" -> "Name": a mail address is not kept. */
const nameOnly = (trailer: string): string => trailer.replace(/\s*<[^>]*>\s*$/, "").trim();
export const gitPathKey = (rel: string): string => rel.split("\\").join("/").normalize("NFC");

export async function gitWriters(dir: string): Promise<GitWriters> {
  const shallow = (await git(dir, ["rev-parse", "--is-shallow-repository"], 10_000)).trim() === "true";
  // Newest commit first. %x1e starts a commit, %x1f ends its author and its co-authors, then the files it touched, NUL separated.
  const log = await git(
    dir,
    ["log", "--no-renames", "--no-ext-diff", "--no-textconv", "--relative", "--name-only", "-z", "--format=%x1e%an%x1f%(trailers:key=Co-authored-by,valueonly,separator=%x1d)%x1f", "--", "."],
    120_000
  );
  const seen = new Map<string, { last: string; first: string; all: Set<string> }>();
  for (const commit of log.split("\x1e").slice(1)) {
    const [author = "", co = "", paths = ""] = commit.split("\x1f");
    const people = [author, ...co.split("\x1d").map(nameOnly)].map((s) => s.trim()).filter(Boolean);
    if (!people.length) continue;
    for (const raw of paths.split("\0")) {
      const rel = gitPathKey(raw.replace(/^\n/, ""));
      if (!rel) continue;
      const f = seen.get(rel) ?? { last: people[0], first: "", all: new Set<string>() };
      f.first = people[0];
      for (const p of people) f.all.add(p);
      seen.set(rel, f);
    }
  }
  const files = new Map<string, WriterClaim>();
  for (const [rel, f] of seen) {
    const c = claimOf([f.last, ...f.all], f.first);
    if (c) files.set(rel, c);
  }
  return { files, shallow };
}
