// Why a held write was rejected (Unreleased). A person who rejects a held write can say why in one line, and the next agent
// sees it: a read of the note an edit was for says "rejected before: ...", the writer's own catch-up and session start say
// why, and the exact same change written again is held again with the reason instead of being stored.
//
// The rejected text itself is never kept. A record holds: the held write's id, the note an edit was for, the namespace, the
// writer who tried, who rejected it and whether that was a person (the CLI, or a dashboard opened from a terminal), when,
// the reason, and a KEYED hash of the rejected title and text (HMAC with the store's own feed key, so the hash cannot be
// used to check a guess about the text). A new note's title is not stored: it is part of the rejected text, and the keyed
// hash already covers it, so "a new note with the same title in the same namespace" is matched without keeping the words.
//
// Storage: its own side table `held_rejections` (+ a delete trigger on notes), made by the first rejection that records a
// decision. No schema bump, so an older Monomem still opens the file; it just does not see the table. Kept: the latest
// REJECTIONS_KEPT per note (for a new note: per writer and namespace), none older than REJECTION_DAYS. The reason is
// sealed at rest when encryption is on. Free functions over the Store. Imports `type { Store }` only.

import type { QuarantineEntry, Store } from "../store.js";
import { currentWriter } from "../actor.js";
import { ValidationError } from "../errors.js";
import { lintContent, type LintFinding } from "../lint.js";
import { ENC_PREFIX_V3, decryptV3, encryptV3 } from "../crypto.js";

/** Longest reason kept (characters, counted as code points). Longer is cut there. */
export const MAX_REJECT_REASON = 200;
/** Records kept per note (an edit), or per writer and namespace (a new note). */
export const REJECTIONS_KEPT = 20;
/** Records older than this are dropped. */
export const REJECTION_DAYS = 180;
/** How many a read of a note shows, newest first. */
export const REJECTIONS_SHOWN = 3;
const DAY_MS = 86_400_000;
const HASH_DOMAIN = "monomem-held-rejection-v1";

const SCHEMA = `CREATE TABLE IF NOT EXISTS held_rejections (
  id INTEGER PRIMARY KEY,
  held_id INTEGER NOT NULL,
  op TEXT NOT NULL,
  target_id INTEGER,
  namespace TEXT NOT NULL,
  writer TEXT NOT NULL,
  rejected_by TEXT NOT NULL,
  by_person INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  text_hash TEXT,
  sensitivity TEXT
);
CREATE INDEX IF NOT EXISTS idx_held_rejections_target ON held_rejections(target_id, at);
CREATE INDEX IF NOT EXISTS idx_held_rejections_hash ON held_rejections(text_hash);
CREATE INDEX IF NOT EXISTS idx_held_rejections_writer ON held_rejections(writer, at);
CREATE TRIGGER IF NOT EXISTS held_rejections_ad AFTER DELETE ON notes BEGIN DELETE FROM held_rejections WHERE target_id = old.id; END;`;

/** What a reject path passes in. */
export interface RejectDecision {
  /** The reason as the person typed it; cleaned and checked here (cleanReason). */
  reason?: unknown;
  /** REST only: the request carries a dashboard session opened from a terminal on this computer (a person, like the CLI). */
  dashboard?: boolean;
}

/** One rejection as the store keeps it (never the rejected text). */
export interface Rejection {
  id: number;
  op: "create" | "update";
  target_id: number | null;
  namespace: string;
  /** Who wrote the held write. */
  writer: string;
  /** Who rejected it (the server-stamped writer of the reject call). */
  rejected_by: string;
  /** The CLI, or a dashboard opened from a terminal. An admin key or an MCP connection is not checked to be a person. */
  by_person: boolean;
  at: string;
  /** "" when no reason was given. */
  reason: string;
}

const aad = (id: number): string => `rejection|${id}`;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
/** Invisible and direction-changing characters, and the tag block: dropped so a reason reads as what it shows. */
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;

/**
 * The reason as it is stored: control characters become spaces, invisible ones go, runs of space become one, trimmed, and
 * cut at MAX_REJECT_REASON characters (`cut` says so). A reason that holds a secret (the memory linter's secret check: a known
 * key shape, this server's own key, or a random-looking token) is refused, so nothing is rejected.
 */
export function cleanReason(raw: unknown): { reason: string; cut: boolean } {
  if (raw === undefined || raw === null) return { reason: "", cut: false };
  if (typeof raw !== "string") throw new ValidationError(`reason must be text (one line, at most ${MAX_REJECT_REASON} characters)`);
  const text = raw.replace(CONTROL, " ").replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
  // The whole text is checked, before any cut: a key cut in half is still a secret.
  const secret = text ? lintContent({ body: text }).find((f) => f.category === "secret" || f.category === "entropy") : undefined;
  if (secret) throw new ValidationError(`the reason looks like it holds a secret (${secret.label}), so nothing was rejected. Write the reason again without it.`);
  const chars = Array.from(text);
  if (chars.length <= MAX_REJECT_REASON) return { reason: text, cut: false };
  return { reason: chars.slice(0, MAX_REJECT_REASON).join("").trimEnd(), cut: true };
}

/** The keyed hash of one change: its kind, and the title and text it sets (null = not part of the change). */
export function changeHash(s: Store, op: "create" | "update", title: string | null, body: string | null): string | null {
  if (title === null && body === null) return null; // a change of tags, source or namespace only: nothing to match on
  return s.keyedHash(HASH_DOMAIN, JSON.stringify([op, title, body]));
}

/**
 * The keyed hash of held write `id` as it is now, or null when it has no title or text change, or does not open (damaged,
 * key changed: it can still be rejected, it just cannot be matched later). An edit counts only what it changes: a title or
 * text equal to the note's own, while the note is still the version the edit was held against, is not part of the change.
 */
function heldHash(s: Store, id: number): string | null {
  // Best effort: nothing here may stop a person from throwing a held write away (the record is then kept without a hash).
  try {
    const row = s.db.prepare("SELECT * FROM quarantine WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    if (!row) return null;
    const q: QuarantineEntry = s.quarantineRow({ ...row });
    if (q.op === "create") return changeHash(s, "create", q.title ?? "", q.body ?? "");
    let n: { rev: number; title: string; body: string } | null = null;
    try {
      n = q.target_id !== null ? s.read(q.target_id) : null;
    } catch {
      n = null; // a note that does not open: compare nothing, keep the edit as it was sent
    }
    const same = n !== null && row.if_rev !== null && n.rev === Number(row.if_rev);
    const title = q.title !== null && !(same && q.title === n!.title) ? q.title : null;
    const body = q.body !== null && !(same && q.body === n!.body) ? q.body : null;
    return changeHash(s, "update", title, body);
  } catch {
    return null;
  }
}

/** held_rejections only ever gains rows in practice: an empty answer is re-asked at most once a second. */
const seen = new WeakMap<Store, { any: boolean; at: number }>();
function anyRejections(s: Store): boolean {
  const c = seen.get(s);
  if (c && (c.any || Date.now() - c.at < 1000)) return c.any;
  const has = s.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'held_rejections'").get() !== undefined;
  const any = has && s.db.prepare("SELECT 1 FROM held_rejections LIMIT 1").get() !== undefined;
  seen.set(s, { any, at: Date.now() });
  return any;
}

/** Everything a rejection needs that is read before the row is deleted (outside the write transaction). */
export interface RejectPlan {
  reason: string;
  cut: boolean;
  hash: string | null;
  byPerson: boolean;
}

/** Check the decision and read what the record needs. Throws ValidationError for a bad reason: nothing is rejected then. */
export function planRejection(s: Store, id: number, d: RejectDecision): RejectPlan {
  const { reason, cut } = cleanReason(d.reason);
  return { reason, cut, hash: heldHash(s, id), byPerson: currentWriter() === "cli" || d.dashboard === true };
}

/** Record a rejection. The caller holds the write transaction and has just deleted the held row. */
export function recordRejection(
  s: Store,
  q: { heldId: number; op: string; targetId: number | null; namespace: string; writer: string; sensitivity: string | null },
  p: RejectPlan
): void {
  s.db.exec(SCHEMA);
  const at = new Date().toISOString();
  const op = q.op === "update" ? "update" : "create";
  const id = Number(
    s.db
      .prepare("INSERT INTO held_rejections (held_id, op, target_id, namespace, writer, rejected_by, by_person, at, reason, text_hash, sensitivity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)")
      .run(q.heldId, op, op === "update" ? q.targetId : null, q.namespace, q.writer, currentWriter() || "unknown", p.byPerson ? 1 : 0, at, p.hash, q.sensitivity).lastInsertRowid
  );
  if (p.reason) {
    const key = s.writeKey();
    s.db.prepare("UPDATE held_rejections SET reason = ? WHERE id = ?").run(key ? encryptV3(p.reason, key, aad(id)) : p.reason, id);
  }
  // The caps: none older than REJECTION_DAYS, and the newest REJECTIONS_KEPT per note (or per writer and namespace for a new note).
  s.db.prepare("DELETE FROM held_rejections WHERE at < ?").run(new Date(Date.now() - REJECTION_DAYS * DAY_MS).toISOString());
  if (op === "update" && q.targetId !== null) {
    s.db
      .prepare("DELETE FROM held_rejections WHERE target_id = ? AND id NOT IN (SELECT id FROM held_rejections WHERE target_id = ? ORDER BY at DESC, id DESC LIMIT ?)")
      .run(q.targetId, q.targetId, REJECTIONS_KEPT);
  } else {
    s.db
      .prepare(
        "DELETE FROM held_rejections WHERE target_id IS NULL AND namespace = ? AND writer = ? AND id NOT IN (SELECT id FROM held_rejections WHERE target_id IS NULL AND namespace = ? AND writer = ? ORDER BY at DESC, id DESC LIMIT ?)"
      )
      .run(q.namespace, q.writer, q.namespace, q.writer, REJECTIONS_KEPT);
  }
  seen.set(s, { any: true, at: Date.now() });
}

interface RejectionRow {
  id: number;
  op: string;
  target_id: number | null;
  namespace: string;
  writer: string;
  rejected_by: string;
  by_person: number;
  at: string;
  reason: string;
  sensitivity: string | null;
}
const COLS = "id, op, target_id, namespace, writer, rejected_by, by_person, at, reason, sensitivity";

function openReason(s: Store, v: string, id: number): string {
  if (!v.startsWith(ENC_PREFIX_V3)) return v;
  try {
    return decryptV3(v, s.readKey(), aad(id));
  } catch {
    return "[reason sealed: the key is missing]";
  }
}

function toRejection(s: Store, r: RejectionRow): Rejection {
  return {
    id: Number(r.id),
    op: r.op === "update" ? "update" : "create",
    target_id: r.target_id === null ? null : Number(r.target_id),
    namespace: r.namespace,
    writer: r.writer,
    rejected_by: r.rejected_by,
    by_person: Number(r.by_person) === 1,
    at: r.at,
    reason: r.reason ? openReason(s, r.reason, Number(r.id)) : "",
  };
}

const cutoff = (): string => new Date(Date.now() - REJECTION_DAYS * DAY_MS).toISOString();

/** Rejected edits of note `noteId`, newest first, that this caller may see (a held write above its ceiling is left out). */
export function rejectionsOfNote(s: Store, noteId: number, limit = REJECTIONS_SHOWN): Rejection[] {
  if (!anyRejections(s)) return [];
  const rows = s.db
    .prepare(`SELECT ${COLS} FROM held_rejections WHERE target_id = ? AND op = 'update' AND at >= ? ORDER BY at DESC, id DESC LIMIT ?`)
    .all(noteId, cutoff(), limit * 4) as unknown as RejectionRow[];
  return rows.filter((r) => !s.hiddenByCeiling(r)).slice(0, limit).map((r) => toRejection(s, r));
}

/** `writer`'s rejected held writes since `sinceIso`, newest first (optionally in these namespaces only). */
export function rejectionsOfWriter(s: Store, writer: string, sinceIso: string, namespaces?: string[], limit = REJECTIONS_SHOWN): Rejection[] {
  if (!writer || (namespaces && namespaces.length === 0) || !anyRejections(s)) return [];
  const ns = namespaces ? ` AND namespace IN (${namespaces.map(() => "?").join(",")})` : "";
  const rows = s.db
    .prepare(`SELECT ${COLS} FROM held_rejections WHERE writer = ? AND at >= ?${ns} ORDER BY at DESC, id DESC LIMIT ?`)
    .all(writer, sinceIso > cutoff() ? sinceIso : cutoff(), ...(namespaces ?? []), limit * 4) as unknown as RejectionRow[];
  return rows.filter((r) => !s.hiddenByCeiling(r)).slice(0, limit).map((r) => toRejection(s, r));
}

/**
 * The newest rejection of exactly this change, or null: an edit of the same note, or a new note in the same namespace, whose
 * title and text have the same keyed hash. Looked at only when the store has rejections there, so an ordinary write never
 * computes a hash.
 */
export function rejectedBefore(s: Store, w: { op: "create" | "update"; targetId?: number; namespace?: string; title: string | null; body: string | null }): Rejection | null {
  if (!anyRejections(s) || (w.title === null && w.body === null)) return null;
  const since = cutoff();
  const scope = w.op === "update" ? { sql: "op = 'update' AND target_id = ?", arg: w.targetId ?? -1 } : { sql: "op = 'create' AND target_id IS NULL AND namespace = ?", arg: w.namespace ?? "" };
  if (!s.db.prepare(`SELECT 1 FROM held_rejections WHERE ${scope.sql} AND text_hash IS NOT NULL AND at >= ? LIMIT 1`).get(scope.arg, since)) return null;
  const hash = changeHash(s, w.op, w.title, w.body);
  if (hash === null) return null;
  const row = s.db
    .prepare(`SELECT ${COLS} FROM held_rejections WHERE ${scope.sql} AND text_hash = ? AND at >= ? ORDER BY at DESC, id DESC LIMIT 1`)
    .get(scope.arg, hash, since) as RejectionRow | undefined;
  return row ? toRejection(s, row) : null;
}

/** The hold reason a write gets when it is a change a person already rejected (not a linter finding: it is not counted against the writer). */
export const REJECTED_BEFORE_FINDING: LintFinding = { category: "approval", label: "this exact change was rejected before", field: "title and text" };

/**
 * The write-time half (Store.create / update). An agent's write that is exactly a change a person rejected gets the hold
 * reason (added to `findings`), so it is held again, and what to tell its writer. The local CLI (the operator) is never held
 * this way, and an edit that changes neither the title nor the text is never matched. null when it is not such a change.
 */
export function holdIfRejected(
  s: Store,
  agentWrite: boolean,
  w: { op: "create" | "update"; targetId?: number; namespace?: string; title: string | null | undefined; body: string | null | undefined },
  findings: LintFinding[]
): RejectedBeforeInfo | null {
  if (!agentWrite) return null;
  const r = rejectedBefore(s, { ...w, title: w.title ?? null, body: w.body ?? null });
  if (!r) return null;
  findings.push(REJECTED_BEFORE_FINDING);
  return rejectedBeforeInfo(r);
}

/** One printable line with nothing invisible, no line breaks, and no quote or bracket that could close the text around it. */
const neutral = (v: string, max: number): string =>
  Array.from(v.replace(CONTROL, " ").replace(INVISIBLE, "").replace(/\s+/g, " ").trim().replace(/"/g, "'").replace(/\[/g, "(").replace(/\]/g, ")")).slice(0, max).join("");

/**
 * Who wrote the reason and the reason itself, provenance first, so a reason cannot print a fake "by a person" ahead of the
 * real label: `reason by a person: "duplicates #12"`, `reason by stdio:codex (not checked to be a person): "..."`, `no reason given`.
 */
export function reasonText(r: Pick<Rejection, "reason" | "by_person" | "rejected_by">): string {
  return reasonPhrase(r.reason, reasonBy(r));
}

/** Who wrote a reason, as shown: "a person", or the admin key's or connection's name marked as not checked. */
export function reasonBy(r: Pick<Rejection, "by_person" | "rejected_by">): string {
  return r.by_person ? "a person" : `${neutral(r.rejected_by, 40) || "an admin"} (not checked to be a person)`;
}

/** `reason by <who>: "<reason>"`, or "no reason given". `by` is reasonBy's answer. */
export function reasonPhrase(reason: string, by: string): string {
  return reason ? `reason by ${by}: "${neutral(reason, MAX_REJECT_REASON)}"` : "no reason given";
}

/** The line a read of the note gets: `rejected before: an edit by claude on 2026-12-20, reason by a person: "..."`. */
export function rejectionLine(r: Rejection): string {
  return `rejected before: an edit by ${neutral(r.writer, 60) || "(no writer)"} on ${r.at.slice(0, 10)}, ${reasonText(r)}`;
}

/** What the writer of a held write is told it was: "an edit of #12" or "a new note". */
export function rejectionWhat(r: Pick<Rejection, "op" | "target_id">): string {
  return r.op === "update" && r.target_id !== null ? `an edit of #${r.target_id}` : "a new note";
}

/** What a write held again is told: `this exact change was rejected on 2026-12-20, reason by a person: "..."`. */
export function rejectedBeforeText(r: Rejection): string {
  return `this exact change was rejected on ${r.at.slice(0, 10)}, ${reasonText(r)}`;
}

/** What a write held again carries (QuarantinedError.rejectedBefore), for MCP and REST to tell the writer. Never the held text. */
export interface RejectedBeforeInfo {
  at: string;
  reason: string;
  /** "a person", or the name of the admin key or connection that rejected it, marked as not checked. */
  reason_by: string;
  /** The whole sentence (rejectedBeforeText). */
  text: string;
}
export function rejectedBeforeInfo(r: Rejection): RejectedBeforeInfo {
  return {
    at: r.at,
    reason: r.reason ? neutral(r.reason, MAX_REJECT_REASON) : "",
    reason_by: reasonBy(r),
    text: rejectedBeforeText(r),
  };
}

/** A read reply's note with `rejected_before` lines when a person rejected edits of it (newest REJECTIONS_SHOWN); other notes keep their shape. */
export function withRejectedBefore<T extends { id: number }>(s: Store, n: T): T & { rejected_before?: string[] } {
  const r = rejectionsOfNote(s, n.id);
  return r.length ? { ...n, rejected_before: r.map(rejectionLine) } : n;
}
