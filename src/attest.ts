// Signed writer attestations (1.4.0).
//
// Each database has one Ed25519 key pair. The private key lives in a file
// beside the at-rest key (`.attest-key`, mode 0600) and is NEVER exported,
// backed up or sent anywhere; the public key and its key id go in the header
// of every export. An export signs, for every note, a detached attestation
// over the exporting server's own record of it:
//
//   v1: { server_id, note id, namespace, content hash, written_by, created_by,
//         updated_at, attested_writer, attested_by, merged_from_writers }
//   v2: v1 plus created_at, source, expires_at, archived_at, rev and the
//       export time (`exported_at`, which `not_after` rotation compares against).
//   v3: v2 plus sensitivity, confidence, superseded_by, superseded_at and a
//       hash of the exported history (see v3Fields for the canonical form).
// Exports sign v3; the verifier accepts all three. A v1 or v2 attestation does
// not vouch for the v3 fields: the import treats those as claims (store/attest-import.ts).
//
// An import checks each attestation against a list of public keys the
// importing admin chose to trust. This proves ONE thing: a key the importer
// trusts signed exactly this record, so the content, the namespace and the
// writer labels were not altered after export. It does NOT prove the content is
// true or safe, or that the exporting server's operators labelled honestly, and
// it says nothing about a key nobody added to the trust list. See docs/trust.md.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { chmodSync, constants as fsConstants, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { restrictFile } from "./private-dir.js";
import { DEFAULT_SENSITIVITY } from "./sensitivity.js";

/** The version a new export signs. The verifier accepts every version in SUPPORTED_VERSIONS. */
export const ATTEST_VERSION = 3;
export const SUPPORTED_VERSIONS: readonly number[] = [1, 2, 3];
/** The first version that signs the whole exported record (label, confidence, replaced-by link, history). */
export const ATTEST_FULL_VERSION = 3;
export const ATTEST_KEY_FILENAME = ".attest-key";
const DOMAIN_V1 = "monomem-attest-v1";
const DOMAIN_V2 = "monomem-attest-v2";
const DOMAIN_V3 = "monomem-attest-v3";
const HISTORY_DOMAIN = "monomem-history-v1";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTENT_DOMAIN = "monomem-content-v1";

/** The detached attestation carried in an export, beside each note. */
export interface Attestation {
  v: number;
  /** The exporting database's server_id (also inside the signed bytes). */
  server_id: string;
  /** First 16 hex digits of SHA-256 over the raw public key. */
  key_id: string;
  /** sha256 over the canonical title + body + tags, as the exporter held them. */
  content_hash: string;
  /** Ed25519 signature, base64url. */
  sig: string;
  /** v2: when the exporting server signed this record (ISO-8601, inside the signed bytes). */
  exported_at?: string;
}

/** The fields the signature covers, read from the note exactly as exported. */
export interface AttestedRecord {
  id: number;
  namespace: string;
  title: string;
  body: string;
  tags: readonly string[];
  written_by: string;
  created_by: string;
  updated_at: string;
  attested_writer?: string;
  attested_by?: string;
  merged_from_writers?: readonly string[];
  /** v2 only (signed there; ignored for v1). */
  created_at?: string;
  source?: string;
  expires_at?: string | null;
  archived_at?: string | null;
  rev?: number;
  /** v3 only (signed there; ignored for v1 and v2). Raw values from the note as exported; v3Fields makes them canonical. */
  sensitivity?: unknown;
  confidence?: unknown;
  superseded_by?: unknown;
  superseded_at?: unknown;
  history?: unknown;
}

/**
 * JSON with every object's keys sorted (recursively), so the same value always gives the same text whatever order a file
 * or a parser put the keys in. Arrays keep their order: in a history the order decides which versions an import keeps.
 */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/**
 * The v3 fields in canonical form. An export leaves a field out when it has its default, so absent and the default sign the
 * same: no `sensitivity` is "internal" (the label an import then gives), no confidence / superseded_by / superseded_at is
 * null, and no history (or an empty list) is []. Any other value is signed exactly as it is (a null label is not "internal").
 * The history is signed in the order the export lists it (newest first), each entry with all its fields.
 */
export function v3Fields(r: AttestedRecord): [unknown, unknown, unknown, unknown, string] {
  const history = r.history === undefined || r.history === null ? [] : r.history;
  return [
    r.sensitivity === undefined ? DEFAULT_SENSITIVITY : r.sensitivity,
    r.confidence === undefined ? null : r.confidence,
    r.superseded_by === undefined ? null : r.superseded_by,
    r.superseded_at === undefined ? null : r.superseded_at,
    createHash("sha256").update(canonicalJson([HISTORY_DOMAIN, history])).digest("hex"),
  ];
}

/** sha256 of the canonical form of a note's content: title, body and the sorted, de-duplicated tags. */
export function contentHash(title: string, body: string, tags: readonly string[]): string {
  const t = [...new Set(tags.map((x) => String(x).trim()).filter(Boolean))].sort();
  return createHash("sha256").update(JSON.stringify([CONTENT_DOMAIN, title, body, t])).digest("hex");
}

/** Builders of the exact bytes each attestation version signs (add a version here, not a new code path). */
const SIGNED_BYTES: Record<number, (serverId: string, r: AttestedRecord, hash: string, exportedAt: string) => Buffer> = {
  1: (serverId, r, hash) =>
    Buffer.from(
      JSON.stringify([
        DOMAIN_V1,
        serverId,
        r.id,
        r.namespace,
        hash,
        r.written_by ?? "",
        r.created_by ?? "",
        r.updated_at,
        r.attested_writer ?? "",
        r.attested_by ?? "",
        [...(r.merged_from_writers ?? [])].sort(),
      ])
    ),
  2: (serverId, r, hash, exportedAt) =>
    Buffer.from(
      JSON.stringify([
        DOMAIN_V2,
        serverId,
        r.id,
        r.namespace,
        hash,
        r.written_by ?? "",
        r.created_by ?? "",
        r.updated_at,
        r.attested_writer ?? "",
        r.attested_by ?? "",
        [...(r.merged_from_writers ?? [])].sort(),
        r.created_at ?? "",
        r.source ?? "",
        r.expires_at ?? "",
        r.archived_at ?? "",
        Number.isFinite(r.rev) ? r.rev : 0,
        exportedAt,
      ])
    ),
  3: (serverId, r, hash, exportedAt) =>
    Buffer.from(
      canonicalJson([
        DOMAIN_V3,
        serverId,
        r.id,
        r.namespace,
        hash,
        r.written_by ?? "",
        r.created_by ?? "",
        r.updated_at,
        r.attested_writer ?? "",
        r.attested_by ?? "",
        [...(r.merged_from_writers ?? [])].sort(),
        r.created_at ?? "",
        r.source ?? "",
        r.expires_at ?? "",
        r.archived_at ?? "",
        Number.isFinite(r.rev) ? r.rev : 0,
        exportedAt,
        ...v3Fields(r),
      ])
    ),
};

export interface SigningKey {
  privateKey: KeyObject;
  /** Raw 32-byte public key, base64url (what the trust list stores). */
  publicKey: string;
  keyId: string;
}

/** Key id of a raw public key (base64url). */
export function keyIdOf(publicKey: string): string {
  return createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex").slice(0, 16);
}

/**
 * Domain strings of the 1.5.0 signed audit log and signed receipts (one place, so a signature made for one can never be
 * replayed as the other). docs/verify-receipt.mjs repeats RECEIPT_DOMAIN; test/signed-audit.test.ts checks they agree.
 */
export const AUDIT_DOMAIN = "monomem-audit-v1\n";
export const RECEIPT_DOMAIN = "monomem-receipt-v2";

/** Ed25519 signature over `data`, base64url. */
export function signBytes(key: SigningKey, data: string): string {
  return sign(null, Buffer.from(data), key.privateKey).toString("base64url");
}

/** Check an Ed25519 `sig` (base64url) over `data` with a raw public key (base64url). Never throws. */
export function verifyBytes(publicKey: string, data: string, sig: string): boolean {
  try {
    const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: publicKey }, format: "jwk" });
    return verify(null, Buffer.from(data), key, Buffer.from(sig, "base64url"));
  } catch {
    return false;
  }
}

function publicFromPrivate(privateKey: KeyObject): string {
  const jwk = createPublicKey(privateKey).export({ format: "jwk" }) as { x?: string };
  if (!jwk.x) throw new Error("could not derive the public key");
  return jwk.x;
}

function fromPrivate(privateKey: KeyObject): SigningKey {
  const publicKey = publicFromPrivate(privateKey);
  return { privateKey, publicKey, keyId: keyIdOf(publicKey) };
}

/** Where the signing key lives for a data directory (MONOMEM_ATTEST_KEY_FILE overrides). */
export function attestKeyPath(dataDir: string): string {
  return process.env.MONOMEM_ATTEST_KEY_FILE || join(dataDir, ATTEST_KEY_FILENAME);
}

/** A key pair that lives only in memory (an in-memory database has nowhere to keep one). */
export function ephemeralKey(): SigningKey {
  return fromPrivate(generateKeyPairSync("ed25519").privateKey);
}

/** The key if the file already exists and is readable; never creates one, never throws. */
export function peekSigningKey(dataDir: string): SigningKey | null {
  const p = attestKeyPath(dataDir);
  try {
    return existsSync(p) ? fromPrivate(createPrivateKey(readFileSync(p))) : null;
  } catch {
    return null;
  }
}

/** Tighten the key file to 0600 if it exists (a sync tool or restore may have left it wider). Best effort. */
export function tightenKeyFile(dataDir: string): void {
  try {
    const p = attestKeyPath(dataDir);
    if (existsSync(p)) chmodSync(p, 0o600);
  } catch {
    /* windows / read-only */
  }
}

/** A cheap fingerprint of the key file (inode, mtime, size), "" when there is none: changes when the file is replaced. */
export function keyFileStamp(dataDir: string): string {
  try {
    const st = statSync(attestKeyPath(dataDir));
    return `${st.ino}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}

/**
 * Planned rotation: write a NEW key file beside the old one (temp name, mode
 * 0600) and atomically rename it over the current key, so there is never a moment
 * without a key file. With `keepOldAs`, the old private key is first copied to that
 * path (mode 0600); otherwise it is gone (the caller has already recorded the old
 * PUBLIC key, which is all that verifying earlier exports needs). `beforeSwap` runs with the new key once it is on disk
 * and before it replaces the old one (the signed audit log writes its key-rotate line there, still under the old key).
 */
export function replaceSigningKey(dataDir: string, keepOldAs?: string, beforeSwap?: (next: SigningKey) => void): SigningKey {
  const p = attestKeyPath(dataDir);
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  const { privateKey } = generateKeyPairSync("ed25519");
  const tmp = `${p}.${process.pid}.${Date.now()}.new`;
  writeFileSync(tmp, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
  restrictFile(tmp); // Windows ACL: the current user only (best effort)
  try {
    chmodSync(tmp, 0o600);
    if (keepOldAs && existsSync(p)) {
      copyFileSync(p, keepOldAs, fsConstants.COPYFILE_EXCL);
      chmodSync(keepOldAs, 0o600);
    }
    beforeSwap?.(fromPrivate(privateKey));
    renameSync(tmp, p);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw e;
  }
  try {
    chmodSync(p, 0o600);
  } catch {
    /* windows */
  }
  return fromPrivate(privateKey);
}

/**
 * Copy the key file to `dest` (mode 0600) without ever writing through a symlink or over an existing
 * file: the destination must not exist (not even as a dangling link) and is created exclusively.
 */
export function copyKeyFileExclusive(src: string, dest: string): void {
  try {
    lstatSync(dest);
    throw Object.assign(new Error(`${dest} already exists; refusing to overwrite it`), { code: "EEXIST_DEST" });
  } catch (e) {
    if ((e as { code?: string }).code === "EEXIST_DEST") throw e;
    /* ENOENT: free to create */
  }
  copyFileSync(src, dest, fsConstants.COPYFILE_EXCL);
  try {
    chmodSync(dest, 0o600);
  } catch {
    /* windows */
  }
}

/** MONOMEM_ATTEST_MIN_VERSION: the oldest attestation version an import still believes (default 1, at most the current version). */
export function attestMinVersion(): number {
  const raw = (process.env.MONOMEM_ATTEST_MIN_VERSION ?? "").trim();
  if (!raw) return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return 1;
  return Math.min(n, ATTEST_VERSION);
}

/**
 * Load this data directory's signing key, creating it on first use. The file is
 * written atomically (temp file, then a rename that never replaces an existing
 * key) with mode 0600; a corrupt file throws rather than being replaced, so a
 * damaged key can never silently turn into a new identity.
 */
export function loadOrCreateSigningKey(dataDir: string): SigningKey {
  const p = attestKeyPath(dataDir);
  if (existsSync(p)) {
    try {
      return fromPrivate(createPrivateKey(readFileSync(p)));
    } catch (e) {
      throw new Error(`the attestation key ${p} is unreadable (${(e as Error).message}); restore it or move it aside to create a new one`);
    }
  }
  try {
    mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  } catch (e) {
    const where = process.env.MONOMEM_ATTEST_KEY_FILE ? `MONOMEM_ATTEST_KEY_FILE=${p}` : p;
    throw new Error(`cannot create the attestation key location for ${where}: ${(e as Error).message}`);
  }
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" });
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, pem, { mode: 0o600, flag: "wx" });
  restrictFile(tmp); // Windows ACL: the current user only (best effort)
  try {
    chmodSync(tmp, 0o600);
  } catch {
    /* windows */
  }
  try {
    // No-clobber publish: a hard link fails if another process created the key first, and then theirs wins.
    try {
      linkSync(tmp, p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return fromPrivate(createPrivateKey(readFileSync(p)));
      if (existsSync(p)) return fromPrivate(createPrivateKey(readFileSync(p)));
      renameSync(tmp, p); // a file system without hard links
    }
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      /* already renamed or removed */
    }
  }
  try {
    chmodSync(p, 0o600);
  } catch {
    /* windows */
  }
  return fromPrivate(privateKey);
}

/** Attest one note as `serverId` (always the current version). `exportedAt` is signed too. */
export function signRecord(key: SigningKey, serverId: string, r: AttestedRecord, exportedAt: string = new Date().toISOString()): Attestation {
  const hash = contentHash(r.title, r.body, r.tags);
  const sig = sign(null, SIGNED_BYTES[ATTEST_VERSION](serverId, r, hash, exportedAt), key.privateKey).toString("base64url");
  return { v: ATTEST_VERSION, server_id: serverId, key_id: key.keyId, content_hash: hash, sig, exported_at: exportedAt };
}

/** One public key the importer trusts. */
export interface TrustedAttester {
  public_key: string;
  /** Pin: only attestations naming this server id verify under the key. Empty = any server id except this database's own. */
  server_id: string;
  label: string;
  /** Trust in the key ends at this time (checked against the verification time and the signed `exported_at`). An expiry, not a revocation. ISO-8601 or empty. */
  not_after?: string;
}

export type VerifyReason =
  | "no attestation"
  | "malformed attestation"
  | "attester key not trusted"
  | "server id does not match the trusted key"
  | "attester key expired"
  | "attester key revoked"
  | "attestation version too old"
  | "signature does not match the note";

export type VerifyResult = { ok: true; attester: Attestation; label: string } | { ok: false; reason: VerifyReason; key_id?: string; server_id?: string };

/** Parsed public keys, cached by their base64url text: building a KeyObject costs more than the verify itself. */
const PUBLIC_KEY_CACHE = new Map<string, KeyObject>();
let publicKeyBuilds = 0;
/** How many public KeyObjects were built (not served from the cache) since start: lets a test prove the cache works. */
export function publicKeyBuildCount(): number {
  return publicKeyBuilds;
}
function publicKeyObject(pub: string): KeyObject {
  let k = PUBLIC_KEY_CACHE.get(pub);
  if (!k) {
    publicKeyBuilds++;
    k = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: pub }, format: "jwk" });
    if (PUBLIC_KEY_CACHE.size >= 64) PUBLIC_KEY_CACHE.delete(PUBLIC_KEY_CACHE.keys().next().value as string);
    PUBLIC_KEY_CACHE.set(pub, k);
  }
  return k;
}

/** Is `t` an ISO-8601 time that Date can read? */
export function isIso(t: unknown): t is string {
  return typeof t === "string" && t.length >= 10 && t.length <= 40 && !Number.isNaN(Date.parse(t));
}

/** Verification-time facts the caller supplies (all optional; the defaults are the permissive 1.4.1 behaviour). */
export interface VerifyContext {
  /** This database's server id, so the "an unpinned key may not speak for this server" rule does not depend on a key file existing. */
  serverId?: string;
  /** Key ids an admin revoked: nothing signed by them is believed, whatever its date says. */
  revoked?: ReadonlySet<string>;
  /** Oldest attestation version believed (MONOMEM_ATTEST_MIN_VERSION). */
  minVersion?: number;
  /** Verification time (ms since epoch); `not_after` is compared against it. Default: now. */
  now?: number;
}

/**
 * Check a note's attestation against the trusted keys (`trusted` is keyed by
 * key id). `own` is this database's own key, trusted for its own server id
 * only; it may be null (no key on disk yet: nothing of ours can be verified)
 * or a function evaluated at most once when an attestation names a key.
 */
export function verifyRecord(
  a: unknown,
  r: AttestedRecord,
  trusted: ReadonlyMap<string, TrustedAttester>,
  own: { keyId: string; publicKey: string; serverId: string } | null | (() => { keyId: string; publicKey: string; serverId: string } | null),
  ctx: VerifyContext = {}
): VerifyResult {
  if (a === undefined || a === null) return { ok: false, reason: "no attestation" };
  const x = a as Partial<Attestation>;
  if (
    typeof a !== "object" ||
    typeof x.v !== "number" ||
    !SUPPORTED_VERSIONS.includes(x.v) ||
    typeof x.server_id !== "string" ||
    !UUID_RE.test(x.server_id) ||
    typeof x.key_id !== "string" ||
    !/^[0-9a-f]{16}$/.test(x.key_id) ||
    typeof x.sig !== "string" ||
    typeof x.content_hash !== "string" ||
    (x.v >= 2 && !isIso(x.exported_at))
  ) {
    return { ok: false, reason: "malformed attestation" };
  }
  const att = x as Attestation;
  if (ctx.revoked?.has(att.key_id)) return { ok: false, reason: "attester key revoked", key_id: att.key_id, server_id: att.server_id };
  if (ctx.minVersion !== undefined && att.v < ctx.minVersion) return { ok: false, reason: "attestation version too old", key_id: att.key_id, server_id: att.server_id };
  const ownKey = typeof own === "function" ? own() : own;
  const ownServerId = ctx.serverId ?? ownKey?.serverId ?? "";
  let pub: string | undefined;
  let label = "";
  if (ownKey && att.key_id === ownKey.keyId) {
    // Our own key speaks only for our own server id (a restore of our own export).
    if (att.server_id !== ownKey.serverId) return { ok: false, reason: "server id does not match the trusted key", key_id: att.key_id, server_id: att.server_id };
    pub = ownKey.publicKey;
    label = "this server";
  } else {
    const t = trusted.get(att.key_id);
    if (!t) return { ok: false, reason: "attester key not trusted", key_id: att.key_id, server_id: att.server_id };
    // A pinned key speaks for its one server. An UNPINNED entry (explicit any-server) may name any server except this one.
    if (t.server_id ? t.server_id !== att.server_id : ownServerId !== "" && att.server_id === ownServerId) {
      return { ok: false, reason: "server id does not match the trusted key", key_id: att.key_id, server_id: att.server_id };
    }
    if (t.not_after) {
      // Trust in this key ENDS at not_after, judged against the time of THIS verification. The export time inside the
      // attestation is chosen (and signed) by the exporter, so it alone could be backdated by whoever holds the key; it
      // is still checked as well, and a v1 attestation (no signed time) is refused under an expiring key.
      // This is an expiry, not a revocation: to cut off a leaked key at once use `trust attester-revoke`.
      const cutoff = Date.parse(t.not_after);
      const now = ctx.now ?? Date.now();
      if (att.v < 2 || !att.exported_at || (!Number.isNaN(cutoff) && (now > cutoff || Date.parse(att.exported_at) > cutoff))) {
        return { ok: false, reason: "attester key expired", key_id: att.key_id, server_id: att.server_id };
      }
    }
    pub = t.public_key;
    label = t.label;
  }
  const recomputed = contentHash(r.title, r.body, r.tags);
  try {
    const key = publicKeyObject(pub);
    const bytes = SIGNED_BYTES[att.v](att.server_id, r, recomputed, att.exported_at ?? "");
    const ok = recomputed === att.content_hash && verify(null, bytes, key, Buffer.from(att.sig, "base64url"));
    return ok ? { ok: true, attester: att, label } : { ok: false, reason: "signature does not match the note", key_id: att.key_id, server_id: att.server_id };
  } catch {
    return { ok: false, reason: "signature does not match the note", key_id: att.key_id, server_id: att.server_id };
  }
}

/** Is `s` a plausible raw Ed25519 public key (32 bytes, base64url)? */
export function isPublicKey(s: unknown): s is string {
  return typeof s === "string" && /^[A-Za-z0-9_-]{43}$/.test(s);
}

/** Is `s` a lower- or upper-case UUID (a server id)? */
export function isServerId(s: unknown): s is string {
  return typeof s === "string" && UUID_RE.test(s.toLowerCase());
}

/** What parseTrustedAttestersEnv could not use, for a loud startup warning. */
export interface EnvAttesterIssue {
  entry: string;
  problem: string;
}

/**
 * MONOMEM_TRUSTED_ATTESTERS. Two forms:
 *   `<server id>=<public key>` entries separated by commas, whitespace or
 *       semicolons (keys are the base64url key printed by `monomem trust identity`);
 *   a JSON array `[{"public_key":"...","server_id":"...","label":"...","not_after":"..."}]`.
 * Every entry must name the server id it speaks for; a bare key (no server
 * id) is refused, because such a key could claim to be any peer. Entries
 * that cannot be used are returned in `issues`, never silently dropped.
 */
export function parseTrustedAttestersEnvDetailed(raw: string | undefined): { attesters: TrustedAttester[]; issues: EnvAttesterIssue[] } {
  const attesters: TrustedAttester[] = [];
  const issues: EnvAttesterIssue[] = [];
  const text = (raw ?? "").trim();
  if (!text) return { attesters, issues };
  const accept = (entry: string, key: unknown, sid: unknown, label: unknown, notAfter: unknown): void => {
    const k = typeof key === "string" ? key.trim() : "";
    const sidS = typeof sid === "string" ? sid.trim().toLowerCase() : "";
    if (!isPublicKey(k)) return void issues.push({ entry, problem: "not a 43-character base64url public key" });
    if (!sidS) return void issues.push({ entry, problem: "no server id: write <server id>=<public key> (a key without a pin could claim to be any server)" });
    if (!isServerId(sidS)) return void issues.push({ entry, problem: "the server id is not a UUID" });
    if (notAfter !== undefined && notAfter !== "" && !isIso(notAfter)) return void issues.push({ entry, problem: "not_after is not an ISO-8601 time" });
    attesters.push({
      public_key: k,
      server_id: sidS,
      label: typeof label === "string" && label ? label.slice(0, 100) : "env",
      ...(typeof notAfter === "string" && notAfter ? { not_after: notAfter } : {}),
    });
  };
  if (text.startsWith("[") || text.startsWith("{")) {
    try {
      const v = JSON.parse(text) as unknown;
      const list = Array.isArray(v) ? v : [v];
      for (const e of list) {
        const o = (e && typeof e === "object" ? e : {}) as Record<string, unknown>;
        accept(typeof o.public_key === "string" ? o.public_key.slice(0, 12) + "..." : "(entry)", o.public_key, o.server_id, o.label, o.not_after);
      }
    } catch {
      issues.push({ entry: text.slice(0, 20), problem: "looks like JSON but does not parse" });
    }
    return { attesters, issues };
  }
  for (const part of text.split(/[\s,;]+/)) {
    if (!part) continue;
    const eq = part.indexOf("=");
    accept(part.slice(0, 60), eq >= 0 ? part.slice(eq + 1) : part, eq >= 0 ? part.slice(0, eq) : "", "env", undefined);
  }
  return { attesters, issues };
}

/** The usable entries of MONOMEM_TRUSTED_ATTESTERS (see parseTrustedAttestersEnvDetailed). */
export function parseTrustedAttestersEnv(raw: string | undefined): TrustedAttester[] {
  return parseTrustedAttestersEnvDetailed(raw).attesters;
}

// Import trust marks (kept in its own file; re-exported here because store.ts has a hard size limit and already imports this module).
export { stripImportTrust, describeTrustStripped, type TrustStripped } from "./import-trust.js";
