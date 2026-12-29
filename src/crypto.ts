// At-rest encryption for note bodies (AES-256-GCM).
//
// WHY THIS SHAPE. Monomem's keyword search is SQLite FTS5 over an
// external-content index of `notes(title, body, tags)`, maintained by SQL
// triggers. You cannot encrypt the `body` column in place: the trigger would
// happily index the ciphertext, and every search would silently match
// base64 noise. So ciphertext lives in a SEPARATE column (`body_enc`) and
// `body` is left empty for encrypted notes -- FTS then indexes title+tags
// only, which is the honest tradeoff of at-rest encryption with a plaintext
// index. Reads decrypt at the single row->record boundary, so every consumer
// (REST, MCP, dashboard, export) sees plaintext without knowing.
//
// WHAT IS AND IS NOT PROTECTED. Bodies (the sensitive part: pasted secrets,
// private context) are encrypted. Titles, tags and timestamps stay plaintext
// because search and namespace isolation both need them. That residual leak
// is real and documented, not hidden -- see the README "Encryption at rest"
// section. For full-file protection use OS disk encryption too.
//
// DEPENDENCY-FREE on purpose: node:crypto only, same as the rest of the
// project. The key is a 32-byte random file beside the database, mode 0600.

import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { restrictFile } from "./private-dir.js";

/**
 * Envelope version prefixes.
 *
 * v1: `v1:<iv>:<tag>:<ct>`  -- no associated data (1.2.0 and earlier). Still
 *     READ forever so existing databases keep working.
 * v2: `v2:<iv>:<tag>:<ct>`  -- GCM additional authenticated data (AAD) binds
 *     the ciphertext to the row it belongs to (`<id>|<namespace>` for notes),
 *     so a body_enc copied into another note/namespace fails to decrypt
 *     instead of silently reading as that note's body.
 * New writes made with an AAD are v2; calls without an AAD still emit v1.
 */
export const ENC_PREFIX = "v1:";
export const ENC_PREFIX_V2 = "v2:";
const ALGO = "aes-256-gcm";
const KEY_BYTES = 32;
const IV_BYTES = 12; // GCM standard nonce length
const TAG_BYTES = 16;

/** The AAD that binds a note's ciphertext to its row. */
export function noteAad(id: number, namespace: string): string {
  return `${id}|${namespace}`;
}

/** The AAD that binds a sealed capture event output or input (capture.ts) to its row; the two never open each other. */
export function captureAad(seq: number, sessionId: string, field: "output" | "input" = "output"): string {
  return `${field === "input" ? "capture-input" : "capture"}|${seq}|${sessionId}`;
}

/**
 * v3 (1.5.0 S-05): the same envelope as v2, with a prefix that says the AAD includes the row id (quarantine rows). A v3
 * body relabelled v2 does not open under the older, id-less AAD: the AAD itself differs.
 */
export const ENC_PREFIX_V3 = "v3:";
export function encryptV3(plaintext: string, key: Buffer, aad: string): string {
  return ENC_PREFIX_V3 + encrypt(plaintext, key, aad).slice(ENC_PREFIX_V2.length);
}
export function decryptV3(envelope: string, key: Buffer | null, aad: string): string {
  if (!key) throw new Error("monomem: this held write is encrypted but no key file is present. Restore the key.");
  return decrypt(ENC_PREFIX_V2 + envelope.slice(ENC_PREFIX_V3.length), key, aad);
}

/** `v3:` + a 12-byte IV, a 16-byte tag and the ciphertext, each in base64: the shape encryptV3 writes, nothing else. */
const V3_SHAPE = /^v3:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
/**
 * Whether `v` has the exact shape of a sealed value (encryptV3). Side tables with no sealed column use it, so a plain text
 * that only starts with "v3:" ("v3: the old API") is not taken for a sealed one. It says nothing about whether it opens.
 */
export function isV3Envelope(v: unknown): v is string {
  return typeof v === "string" && V3_SHAPE.test(v);
}

/** The AAD that binds a sealed capture-spool line (capture.ts) to its spool id, so a line moved under another id does not open. */
export function spoolAad(spoolId: string): string {
  return `spool|${spoolId}`;
}

/** Default key location: beside the database, in the data dir. */
export const KEY_FILENAME = ".key";

/** Resolved key path, honoring MONOMEM_KEY_FILE for tests / custom layouts. */
export function keyPath(dataDir: string): string {
  return process.env.MONOMEM_KEY_FILE || join(dataDir, KEY_FILENAME);
}

/**
 * Whether at-rest encryption is active.
 *
 * Opt-in by PRESENCE of a key file, not by an env flag: the key file is the
 * source of truth. A stale MONOMEM_ENCRYPT=1 with no key would produce
 * unreadable notes, so we never infer "on" from an environment variable
 * alone. `monomem encrypt enable` creates the key; `disable` removes it.
 * Nor "off" (1.5.0 S-06): MONOMEM_ENCRYPT=0 used to change only what status
 * printed while the Store kept sealing by the key file. It is not read.
 */
export function encryptionEnabled(dataDir: string): boolean {
  return keyFilePresent(keyPath(dataDir));
}

/** Whether a key file is at `p`. True also when it is there but cannot be read: the safe answer (nothing goes out decrypted, no new key over it). */
export function keyFilePresent(p: string): boolean {
  try {
    return statKeyFile(p) !== null;
  } catch {
    return true;
  }
}

/** For reports and checks: "on" (a key file), "off" (none), or the error when it is there but cannot be read. */
export function keyFileState(dataDir: string): "on" | "off" | KeyFileUnreadableError {
  try {
    return statKeyFile(keyPath(dataDir)) ? "on" : "off";
  } catch (e) {
    if (e instanceof KeyFileUnreadableError) return e;
    throw e;
  }
}

/** Codes that can clear by themselves (another program holds the file for a moment): tried again for about a second. */
const TEMPORARY = new Set(["EBUSY", "EAGAIN", "EMFILE", "ENFILE", "EIO", ...(process.platform === "win32" ? ["EPERM"] : [])]);
/** Waits (ms) between those tries. */
const KEY_RETRY_WAITS = [20, 40, 80, 160, 320, 480];
/**
 * After a look that failed, every look at that file fails at once for this long: one wait, not one per write or search.
 * Timed with performance.now(), which never steps back: a system clock moved back must not keep a readable key refused.
 */
const FAILURE_MEMORY_MS = 1000;
const recentFailures = new Map<string, { until: number; why: string }>();
/** "There is no key file", as opposed to "it could not be read". A link that points nowhere is not "no file". */
const NO_FILE = /^(?:ENOENT|ENOTDIR)$/;
/** Why a key file that is a link to nothing cannot be read (a drive that is not connected, say). */
export const DANGLING_LINK = "a link to a file that is not there";

/**
 * A key file that is there but cannot be read. Never read as "no key": that turned a write to an encrypted store into a
 * plain one, and let `encrypt enable` or a sync write a new key over the one that opens the notes. On Windows, for example,
 * a virus scanner or an indexer can hold a file for a moment.
 */
export class KeyFileUnreadableError extends Error {
  /** The system's code (EBUSY, EACCES, ...) or DANGLING_LINK. Not named `code`: Store.isReadOnlyError takes an EACCES or EPERM `code` for a read-only folder. */
  readonly why: string;
  /** The same for a caller on another machine (MCP, REST): no file path. */
  readonly remote: string;
  /** Whether trying again soon can work (the 503 answer's Retry-After). */
  readonly temporary: boolean;
  /** What to do, in plain words (it depends on the cause). */
  readonly advice: string;
  /** The key file (for this computer's own messages; `remote` leaves it out). */
  readonly path: string;
  /** What is wrong with it, after "the key file <path>": "is there but cannot be read (EACCES)", "is a link to ...". */
  readonly state: string;
  constructor(p: string, why: string) {
    const what = why === DANGLING_LINK ? `is ${DANGLING_LINK}` : `is there but cannot be read (${why})`;
    const advice = keyAdvice(why);
    super(`monomem: the encryption key file ${p} ${what}. Nothing was changed: without the key a note would be stored unsealed. ${advice}`);
    this.path = p;
    this.state = what;
    this.advice = advice;
    this.why = why;
    this.temporary = TEMPORARY.has(why);
    this.remote =
      `Nothing was changed: Monomem cannot read its encryption key file right now (${why === DANGLING_LINK ? "a link that points nowhere" : why}). ` +
      (this.temporary ? "Try again in a moment." : "The person who runs Monomem needs to check the key file.");
  }
}

/** The KeyFileUnreadableError behind `e`: itself, or the cause of a note that could not be opened. Null for anything else. */
export function keyFileProblem(e: unknown): KeyFileUnreadableError | null {
  if (e instanceof KeyFileUnreadableError) return e;
  const inner = (e as { keyUnreadable?: unknown } | null)?.keyUnreadable;
  return inner instanceof KeyFileUnreadableError ? inner : null;
}

/**
 * When no copy of a missing key is left: what really exists (never "make a new key": it could not open the notes). The
 * store still opens without the key, so titles and tags can still be read.
 */
export const LOST_KEY =
  "If no copy of the key is left, the sealed note bodies cannot be read again (titles and tags still can): put back a database backup made before encryption was on (monomem backup restore <folder>), or move state.db aside and start a new store. Do not make a new key: it could not open the notes sealed with the old one.";

/**
 * The same for a key file that is there but damaged, or a link to nothing (`what`): nothing opens while it is in place, so
 * moving it aside comes first; after that the steps for a missing key work.
 */
export function noCopyLeftSteps(what: string): string {
  return (
    `If no copy of the key is left, first move ${what} aside: nothing opens while it is there. Then put back a database backup made before ` +
    "encryption was on (monomem backup restore <folder>), or move state.db aside and start a new store; the sealed note bodies cannot be read again. " +
    "Do not make a new key: it could not open the notes sealed with the old one."
  );
}

/** What to do when there is no key file where the store looks and sealed notes need it, in plain words. */
export function missingKeyAdvice(p: string): string {
  const env = process.env.MONOMEM_KEY_FILE?.trim() ? `MONOMEM_KEY_FILE points at ${p}, and there is no file there: if it is on a drive that is not connected, connect it. ` : "";
  return (
    `${env}Restore the key file ${p} from your backup (or copy it from another computer, or a password manager). ` +
    `A database backup made while encryption was on will not help on its own: it is sealed with the same key. ${LOST_KEY}`
  );
}

function keyAdvice(why: string): string {
  if (why === DANGLING_LINK) return `Connect the drive it is on, or point the link at the key, then try again. Find a copy if the drive is gone (another computer, a backup made with --include-key, a password manager). ${noCopyLeftSteps("the link")}`;
  if (why === "EMFILE" || why === "ENFILE") return "Too many files are open on this computer: close some programs, then try again.";
  if (why === "EIO") return "The disk reported an error: check the drive (a network or removable drive may have dropped), then try again.";
  if (TEMPORARY.has(why)) return "Another program may hold it for a moment (for example a virus scanner, or a backup or sync tool). Try again; if this keeps happening, find what holds the file.";
  if (why === "EACCES" || why === "EPERM") return "Check its permissions: the user that runs Monomem must be able to read it. Do not copy a key from a backup over it unless you know it is the same key.";
  return "Check the file, then try again.";
}

/** A link at `p` itself (symbolic link or junction), whatever it points at. */
function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Run `fn` on the key file at `p`; null when there is none. A temporary failure is tried again for about a second; any
 * other failure, or one still there after that, is a KeyFileUnreadableError, and so is every look for a second after it.
 */
function onKeyFile<T>(p: string, fn: () => T): T | null {
  const known = recentFailures.get(p);
  if (known && known.until > performance.now()) throw new KeyFileUnreadableError(p, known.why);
  for (let i = 0; ; i++) {
    let why: string;
    try {
      const v = fn();
      recentFailures.delete(p);
      return v;
    } catch (e) {
      const code = String((e as NodeJS.ErrnoException).code ?? "");
      if (!code) throw e;
      if (NO_FILE.test(code) && !isLink(p)) {
        recentFailures.delete(p);
        return null;
      }
      if (TEMPORARY.has(code) && i < KEY_RETRY_WAITS.length) {
        waitBetweenTries(KEY_RETRY_WAITS[i]);
        continue;
      }
      why = NO_FILE.test(code) ? DANGLING_LINK : code;
    }
    recentFailures.set(p, { until: performance.now() + FAILURE_MEMORY_MS, why });
    throw new KeyFileUnreadableError(p, why);
  }
}

const sleepMs = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
let waitBetweenTries: (ms: number) => void = sleepMs;
/** @internal Tests only: stand in for the waits between tries on the key file, so a test counts them (undefined: the real wait). */
export function setKeyWaitForTests(f: ((ms: number) => void) | undefined): void {
  waitBetweenTries = f ?? sleepMs;
}

/** @internal Tests only: forget the remembered failures (a test that makes the file readable again looks at once). */
export function forgetKeyFileFailures(): void {
  recentFailures.clear();
}

/** The key file's stat, or null when there is no key file. Throws KeyFileUnreadableError when it is there but cannot be read. */
export function statKeyFile(p: string): Stats | null {
  return onKeyFile(p, () => statSync(p));
}

/**
 * The bytes of the key file at `p`, or null when there is none. Throws KeyFileUnreadableError when it is there but cannot
 * be read, and an error when it is a folder. The caller checks the size (its own words).
 */
export function readKeyFile(p: string): Buffer | null {
  const st = statKeyFile(p);
  if (!st) return null;
  if (st.isDirectory()) {
    throw new Error(
      `monomem: the encryption key path ${p} is a directory, not a file. ` +
        `Point MONOMEM_KEY_FILE at a file (or unset it to use <data dir>/${KEY_FILENAME}).`
    );
  }
  return onKeyFile(p, () => readFileSync(p)); // null: removed between the two looks (encrypt disable moved it aside)
}

/**
 * Load the 32-byte key, or null when no key file exists.
 *
 * Returns null rather than throwing so read paths can degrade to plaintext
 * cleanly when encryption is off. A key file that exists but is the wrong
 * size IS an error (corrupt/partial write) -- silently ignoring it would
 * write new notes with no key while old ones stay encrypted. So is one that
 * is there but cannot be read (KeyFileUnreadableError): only a missing
 * file means "no key".
 */
export function loadKey(dataDir: string): Buffer | null {
  const p = keyPath(dataDir);
  const raw = readKeyFile(p);
  if (raw && raw.length !== KEY_BYTES) {
    throw new Error(
      `monomem: encryption key at ${p} is ${raw.length} bytes, expected ${KEY_BYTES}: it is damaged, and nothing was changed. ` +
        `Put the key back from a copy (another computer, a backup made with --include-key, a password manager). ${noCopyLeftSteps("the damaged key file")}`
    );
  }
  return raw;
}

/**
 * Make a new random key file at `p`, owner-only (0600), unless a file is there: never over one. A key file made by another
 * process since the caller looked is loaded and returned (`created: false`). Written to a temp file, then linked into
 * place: a reader sees no key or a whole one, and the link fails instead of replacing a file that appeared meanwhile. A
 * file system without links (FAT, some network drives) gets the file made with "fail if it exists" instead.
 */
export function createKeyFile(p: string): { key: Buffer; created: boolean } {
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const key = randomBytes(KEY_BYTES);
  const tmp = `${p}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  const there = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "EEXIST";
  try {
    writeFileSync(tmp, key, { mode: 0o600, flag: "wx" });
    restrictFile(tmp); // Windows ACL: the current user only (best effort); the link is the same file
    try {
      chmodSync(tmp, 0o600); // no-op-ish on win32, best effort elsewhere
    } catch {
      /* best effort */
    }
    try {
      linkSync(tmp, p);
    } catch (e) {
      if (!there(e)) {
        writeFileSync(p, key, { mode: 0o600, flag: "wx" }); // no links here: EEXIST is caught below like the link's
        restrictFile(p);
      } else throw e;
    }
  } catch (e) {
    if (!there(e)) throw e;
    const existing = readKeyFile(p);
    if (!existing) throw new Error(`monomem: the key file ${p} changed while a new one was being made. Nothing was changed; run the command again.`);
    if (existing.length !== KEY_BYTES) throw new Error(`monomem: the key file ${p} is ${existing.length} bytes, expected ${KEY_BYTES}. It was left as it is.`);
    return { key: existing, created: false };
  } finally {
    removeKeyCopy(tmp); // a second copy of the key: removed, tried again if held for a moment, never an error (a sweep gets a leftover)
  }
  return { key, created: true };
}

/**
 * Remove a copy of a key at `p` if it is there; tried again for a moment when it is held (a virus scanner on Windows).
 * Never throws: false when it is still there.
 */
export function removeKeyCopy(p: string): boolean {
  for (let i = 0; i < 4; i++) {
    try {
      rmSync(p, { force: true });
      return true;
    } catch {
      if (i < 3) waitBetweenTries([20, 60, 120][i]);
    }
  }
  return false;
}

/** The names a key creation gives its temp copy, after "<key>.tmp-": <pid>-<8 hex> (createKeyFile), or <pid> (before 1.14.0). */
const KEY_TEMP = /^([1-9]\d*)(?:-[0-9a-f]{8})?$/;

/**
 * Remove the temp copies of the key at `p` that a key creation left behind (a crash, or a temp file that could not be
 * removed in time): files named exactly as KEY_TEMP says, and nothing else. One whose process still runs may be in use and
 * is left. Never throws.
 */
export function sweepKeyTemps(p: string): void {
  const prefix = `${basename(p)}.tmp-`;
  let names: string[];
  try {
    names = readdirSync(dirname(p)).filter((f) => f.startsWith(prefix));
  } catch {
    return;
  }
  for (const f of names) {
    const m = KEY_TEMP.exec(f.slice(prefix.length));
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid !== process.pid && running(pid)) continue;
    const full = join(dirname(p), f);
    try {
      if (!lstatSync(full).isFile()) continue;
    } catch {
      continue;
    }
    removeKeyCopy(full);
  }
}

function running(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Put a key file that was moved aside back at `p`, never over a file there (then the aside copy stays where it is, and the
 * store puts it back when it finds the key missing).
 */
export function putKeyBack(aside: string, p: string): void {
  try {
    linkSync(aside, p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return;
    if (statKeyFile(p) !== null) return; // no links on this file system: look, then move
    renameSync(aside, p);
    return;
  }
  removeKeyCopy(aside);
}

/**
 * Create the key file if absent and return the key (createKeyFile: never over a key file that appeared meanwhile).
 */
export function ensureKey(dataDir: string): Buffer {
  const existing = loadKey(dataDir);
  sweepKeyTemps(keyPath(dataDir));
  if (existing) return existing;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return createKeyFile(keyPath(dataDir)).key;
}

/** True when `s` is an encryption envelope we produced. */
export function isEncrypted(s: string | null | undefined): boolean {
  return typeof s === "string" && (s.startsWith(ENC_PREFIX) || s.startsWith(ENC_PREFIX_V2));
}

/**
 * Encrypt `plaintext` -> `v1:<iv>:<tag>:<ciphertext>` (all base64).
 *
 * Each call draws a fresh 12-byte IV, so the same note written twice yields
 * different ciphertext (no deterministic leak). The auth tag binds the
 * ciphertext, so tampering in the DB fails loudly on decrypt instead of
 * returning garbage to an agent.
 */
export function encrypt(plaintext: string, key: Buffer, aad?: string): string {
  assertKey(key);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, key, iv);
  if (aad !== undefined) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${aad !== undefined ? ENC_PREFIX_V2 : ENC_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${ct.toString("base64")}`;
}

/**
 * Decrypt an envelope back to plaintext.
 *
 * Throws on a wrong key or a tampered ciphertext (GCM authentication
 * failure) -- that is deliberate: handing an agent corrupted memory is worse
 * than erroring, and it is the signal that the key file was swapped out.
 */
export function decrypt(envelope: string, key: Buffer, aad?: string): string {
  assertKey(key);
  if (!isEncrypted(envelope)) {
    throw new Error("monomem: not an encrypted value (missing v1:/v2: prefix)");
  }
  const v2 = envelope.startsWith(ENC_PREFIX_V2);
  if (v2 && aad === undefined) {
    throw new Error("monomem: v2 envelope needs its row binding (id|namespace) to decrypt");
  }
  const parts = envelope.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) {
    throw new Error("monomem: malformed encryption envelope (expected iv:tag:ciphertext)");
  }
  const [ivB64, tagB64, ctB64] = parts;
  const iv = Buffer.from(ivB64, "base64");
  const tag = Buffer.from(tagB64, "base64");
  const ct = Buffer.from(ctB64, "base64");
  if (iv.length !== IV_BYTES) throw new Error("monomem: malformed IV in encryption envelope");
  if (tag.length !== TAG_BYTES) {
    throw new Error("monomem: malformed auth tag in encryption envelope");
  }
  const decipher = createDecipheriv(ALGO, key, iv);
  if (v2) decipher.setAAD(Buffer.from(aad as string, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

function assertKey(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
    throw new Error(`monomem: encryption key must be ${KEY_BYTES} bytes`);
  }
}

/**
 * Best-effort decrypt for read paths: returns the plaintext, or the original
 * string when it is not an envelope (a plaintext note in a partially
 * migrated store). NEVER swallows a real authentication failure -- a wrong
 * key must surface, not silently return ciphertext to the caller.
 */
export function decryptIfEncrypted(value: string, key: Buffer | null, aad?: string): string {
  if (!isEncrypted(value)) return value;
  if (!key) {
    throw new Error(
      "monomem: this note is encrypted but no key file is present. " +
        "Restore the key, or the note body cannot be read."
    );
  }
  return decrypt(value, key, aad);
}
