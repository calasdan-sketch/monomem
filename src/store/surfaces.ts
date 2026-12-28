// C-04 (1.5.0): `monomem encrypt status --surfaces`. Every place note content can exist, and whether it is encrypted on
// this store right now, from counts (never the text itself). The wording is kept in step with the table in
// docs/encryption-retention.md: a test fails when a surface listed here is not named there.
// Free function over the Store; Store keeps a one-line delegate. Imports `type { Store }` only.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Store } from "../store.js";
import { SPOOL_FILE } from "../capture.js";
import { passageCount } from "./passages.js";
import { rejectionReasonCounts } from "./rejections.js";
import { flagReasonCounts } from "./flags.js";
import { evidenceCounts } from "./evidence.js";
import { fileRefCounts } from "./file-refs.js";

export interface EncryptionSurface {
  surface: string;
  /** yes / partly / no (counts say), nothing stored, no note text (by design), not checked (outside this database). */
  encrypted: "yes" | "partly" | "no" | "nothing stored" | "no note text" | "not checked" | "not on disk";
  sealed?: number;
  plain?: number;
  detail: string;
}

const verdict = (sealed: number, plain: number): EncryptionSurface["encrypted"] =>
  sealed + plain === 0 ? "nothing stored" : plain === 0 ? "yes" : sealed === 0 ? "no" : "partly";

/** A surface that can be sealed: its counts decide the verdict. */
const counted = (surface: string, sealed: number, plain: number, detail: string): EncryptionSurface => ({ surface, encrypted: verdict(sealed, plain), sealed, plain, detail });
/** A surface that is never sealed: "no" when it holds anything. */
const never = (surface: string, plain: number, detail: string): EncryptionSurface => ({ surface, encrypted: plain ? "no" : "nothing stored", plain, detail });

/** Lines of the capture spool: [sealed, plain]. Sealed lines carry a `sealed` envelope (S-02b). */
function spoolCounts(dataDir: string): [number, number] {
  const p = join(dataDir, SPOOL_FILE);
  if (!existsSync(p)) return [0, 0];
  let sealed = 0;
  let plain = 0;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      if (typeof (JSON.parse(line) as { sealed?: unknown }).sealed === "string") sealed++;
      else plain++;
    } catch {
      plain++; // an unreadable line is not known to be sealed
    }
  }
  return [sealed, plain];
}

/** Conflict folders kept by sync --git (each holds plain Markdown). */
function conflicts(dataDir: string): number {
  try {
    return readdirSync(join(dataDir, "sync-conflicts")).length;
  } catch {
    return 0;
  }
}

/** Markdown files of the daily plain copy (plain-copy.ts; counted here so the store does not load that module). */
function plainFiles(dbPath: string): number {
  try {
    return readdirSync(join(dirname(dbPath), "backups", "plain-notes"), { recursive: true }).filter((f) => String(f).endsWith(".md") && !String(f).startsWith(".git")).length;
  } catch {
    return 0;
  }
}

export function encryptionSurfaces(s: Store, o: { dataDir: string; dbPath: string }): EncryptionSurface[] {
  const n = (sql: string): number => Number((s.db.prepare(sql).get() as { c: number }).c);
  const key = s.sealsWrites();
  const notes = n("SELECT COUNT(*) AS c FROM notes");
  const plainBodies = s.plaintextBodyCount();
  const [spoolSealed, spoolPlain] = spoolCounts(o.dataDir);
  // A captured note made with a key has a fixed title ("Decision (sealed)", "Session 2026-11-14") and no obs.concept tags.
  const capturedWords = n(
    "SELECT COUNT(*) AS c FROM notes WHERE kind IN ('observation','summary') AND NOT ((title LIKE '% (sealed)' OR title GLOB 'Session [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]') AND tags NOT LIKE '%obs.concept:%')"
  );
  const capturedFixed = n("SELECT COUNT(*) AS c FROM notes WHERE kind IN ('observation','summary')") - capturedWords;
  const copies = (s.constructor as typeof Store).preMigrationBackups(o.dbPath).length;
  // ponytail: an access-log preview is counted as sealed by its envelope prefix; a plain preview that happens to start "v2:" counts as sealed.
  const accessSealed = n("SELECT COUNT(*) AS c FROM access_log WHERE query <> '' AND (query LIKE 'v1:%' OR query LIKE 'v2:%')");
  const [evidence, flags, rejections, fileRefs] = [evidenceCounts(s), flagReasonCounts(s), rejectionReasonCounts(s), fileRefCounts(s)];
  return [
    counted("note bodies", s.encryptedCount(), plainBodies, key ? (plainBodies ? "some bodies were written before the key: monomem encrypt enable seals them" : "sealed with the key beside the database") : "no key: monomem encrypt enable"),
    never("note titles", notes, "never encrypted: search, listings and namespaces read them"),
    never("tags", n("SELECT COUNT(*) AS c FROM notes WHERE tags <> ''"), "never encrypted (facts are tags too)"),
    never("sources", n("SELECT COUNT(*) AS c FROM notes WHERE source <> ''") + n("SELECT COUNT(*) AS c FROM confirmations WHERE source <> ''"), "a note's claimed source and confirm sources: never encrypted"),
    counted("old versions", n("SELECT COUNT(*) AS c FROM note_history WHERE body_enc IS NOT NULL"), n("SELECT COUNT(*) AS c FROM note_history WHERE body_enc IS NULL AND body <> ''"), "bodies of kept versions; their titles and tags stay plain"),
    counted("held writes", n("SELECT COUNT(*) AS c FROM quarantine WHERE sealed = 1"), n("SELECT COUNT(*) AS c FROM quarantine WHERE sealed = 0"), "title, body and tags of writes waiting for review"),
    counted(
      "captured prompts and tool output",
      n("SELECT COUNT(*) AS c FROM capture_events WHERE input_enc IS NOT NULL OR output_enc IS NOT NULL"),
      n("SELECT COUNT(*) AS c FROM capture_events WHERE (input_enc IS NULL AND input <> '') OR (output_enc IS NULL AND output <> '')"),
      "raw capture events (kept 7 days); tool names and times stay plain"
    ),
    counted("capture spool", spoolSealed, spoolPlain, `${SPOOL_FILE} lines waiting to be stored; plain lines are from before the key or before 1.5.0`),
    counted("captured titles and tags", capturedFixed, capturedWords, key ? "sealed here = a fixed title and no word tags; older captured notes keep their words" : "no key: captured titles and tags use the words of the session"),
    never("captured file paths and folders", n("SELECT COUNT(*) AS c FROM note_files") + n("SELECT COUNT(*) AS c FROM sessions WHERE cwd <> ''"), "never encrypted: a secret in a file or folder name stays readable"),
    never("imported folder paths", n("SELECT COUNT(*) AS c FROM _meta WHERE key LIKE 'import_folder:%'"), "one list per folder brought in with import --dir --keep-files: file paths, note ids and text hashes, never encrypted; the claimed writers of held files are plain too"),
    never("code anchors", n("SELECT COUNT(*) AS c FROM code_anchors"), "files a note was written about (memory_save files): repository path, file path and git ids, never encrypted"),
    // PLAN I: code_claims exists only once a note carried claims (src/claims.ts creates it).
    never("claim checks", s.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'code_claims'").get() ? n("SELECT COUNT(*) AS c FROM code_claims") : 0, "checks a note carries (memory_save claims): repository path, file paths, check text and line hashes, never encrypted"),
    // 1.6 (PLAN D): memory_save evidence (store/evidence.ts); its side table exists only once a note was saved with evidence.
    ...(evidence ? [counted("observed evidence", evidence[0], evidence[1], "what a writer said it observed (memory_save evidence): sealed with the key; encrypt enable and disable seal and open the ones already there")] : []),
    // Unreleased: the ids an import file named (receipt, task_id ...; store/file-refs.ts); its table exists once an import had any.
    ...(fileRefs ? [counted("file references", fileRefs[0], fileRefs[1], "ids another system's file named for a note (receipt, task_id, request_id ...), an unverified claim: sealed with the key; encrypt enable and disable seal and open the ones already there")] : []),
    counted("flag reasons", flags[0], flags[1], "the one line an agent wrote when it flagged a note as looking wrong (or the linter label of a check --rescan hold): sealed with the key; encrypt enable and disable seal and open the ones already there"),
    // Unreleased: why a person rejected a held write (store/rejections.ts); its side table exists only after the first such reject.
    ...(rejections
      ? [counted("rejection reasons", rejections[0], rejections[1], "the one line written when a held write was rejected: sealed with the key; encrypt enable and disable seal and open the ones already there. The rejected text is not kept, only a keyed hash of it")]
      : []),
    never("search index", notes, plainBodies ? `every title and tag, and the bodies of the ${plainBodies} plain notes; sealed bodies are not indexed on disk` : "every title and tag; sealed bodies are not indexed on disk"),
    {
      surface: "body search index",
      encrypted: "not on disk",
      detail: key
        ? `held in memory by each Monomem process that searches while encryption is on (servers build it at start, the hooks never do): every body's words, decrypted. Monomem never writes it to disk, but the OS can page it to swap or a hibernation file and a crash dump can contain it; MONOMEM_BODY_INDEX=off turns it off (in this process: ${s.bodyIndexInfo().state})`
        : "not used without a key: search reads the on-disk index (swap and crash-dump caveat applies only with a key; MONOMEM_BODY_INDEX=off turns it off)",
    },
    never("passage index", passageCount(s), key ? "passage pooling never runs with a key; encrypt enable drops this index" : "with passage_pooling on: the words of plain note bodies, cut into passages, never encrypted"),
    never("change feed log", n("SELECT COUNT(*) AS c FROM change_log"), "titles of recent changes, kept for the change feed"),
    never("embeddings", n("SELECT COUNT(*) AS c FROM note_vectors"), "vectors are never encrypted; with embeddings on, the decrypted body is sent to your embeddings endpoint"),
    counted("access log", accessSealed, n("SELECT COUNT(*) AS c FROM access_log WHERE query <> ''") - accessSealed, "the redacted 120-character preview of what was asked"),
    { surface: "audit log", encrypted: "no note text", detail: "audit.log holds operations, ids, namespaces and byte counts, never note text" },
    { surface: "server log", encrypted: "no note text", detail: "server.log (start --log) holds paths, ports and errors; Monomem writes no note text there" },
    { surface: "backups", encrypted: "not checked", ...(copies ? { plain: copies } : {}), detail: `a backup is the database as it was then, sealed or not${copies ? `; ${copies} pre-upgrade cop${copies === 1 ? "y" : "ies"} may hold bodies from before the key` : ""}; the key is only in it with --include-key` },
    never("plain copy", plainFiles(o.dbPath), "backups/plain-notes/ (monomem backup --plain on, off by default): decrypted Markdown files, refreshed once a day; with a key it needs a typed yes; --plain off --delete removes them (not .kept/, files set aside for you)"),
    never("sync conflicts", conflicts(o.dataDir), "sync-conflicts/<time>/ in the data folder: the losing side of a sync --git edit conflict, written decrypted"),
    { surface: "project rules files", encrypted: "no", detail: "monomem project-rules copies the decrypted bodies of confirmed notes into the repository's AGENTS.md / CLAUDE.md, which is usually committed" },
    { surface: "exports", encrypted: "no", detail: "monomem export (JSON or a Markdown folder) and GET /export write decrypted bodies: store them accordingly" },
    { surface: "sync files", encrypted: "not checked", detail: "monomem sync --git --encrypt seals every file; without --encrypt the repository holds plain Markdown" },
  ];
}
