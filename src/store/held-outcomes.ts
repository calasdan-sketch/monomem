// What became of a writer's held writes (1.6.1). A write the linter or approve-first held is answered at once ("held, nothing
// stored yet"), but the person decides later, and the writer was never told. This reads what is already recorded: the
// writer_events rows for an approval (held_approved, with the note it became) and a rejection (rejected), and (Unreleased)
// who rejected it and why (store/rejections.ts). Never anything the held write said: ids, counts, dates and the rejecter's
// own reason, so a rejected injected instruction never reaches the agent again. Who decided is said as it is known: an
// approval records no one, and a rejection says "a person" only for the CLI at a terminal or a dashboard opened from one.
// Free function over the Store.

import type { Store } from "../store.js";
import { reasonBy, reasonPhrase, rejectionWhat, rejectionsOfWriter, MAX_REJECT_REASON } from "./rejections.js";

export interface HeldOutcomes {
  /** Held writes a person approved: the note each became (only notes this reader may see now), newest first. */
  approved: Array<{ note_id: number; at: string }>;
  /** Held writes a person rejected (they were never stored). */
  rejected: number;
  /** When the newest rejection happened ("" when none). */
  rejected_at: string;
  /**
   * The newest rejections recorded with their details (at most 3, in these namespaces): what it was, when, who rejected it
   * ("a person", or a name marked "(not checked to be a person)") and the reason ("" when none was given). Rejections from
   * before reasons were kept are in the count only.
   */
  reasons?: Array<{ what: string; note_id?: number; namespace: string; at: string; rejected_by: string; reason: string }>;
}

/** `writer`'s held writes decided since `sinceIso`. null when there is nothing to say. */
export function heldOutcomesOf(s: Store, writer: string, sinceIso: string, namespaces?: string[], limit = 5): HeldOutcomes | null {
  if (!writer || (namespaces && namespaces.length === 0)) return null;
  const rej = s.db
    .prepare("SELECT COUNT(*) AS c, MAX(at) AS at FROM writer_events WHERE writer = ? AND event = 'rejected' AND at >= ?")
    .get(writer, sinceIso) as { c: number; at: string | null };
  const rows = s.db
    .prepare("SELECT note_id, at FROM writer_events WHERE writer = ? AND event = 'held_approved' AND at >= ? AND note_id IS NOT NULL ORDER BY at DESC LIMIT ?")
    .all(writer, sinceIso, limit * 4) as Array<{ note_id: number; at: string }>;
  const approved: HeldOutcomes["approved"] = [];
  for (const r of rows) {
    const n = s.readVisible(Number(r.note_id), { hideArchived: true });
    if (!n || (namespaces && !namespaces.includes(n.namespace))) continue;
    approved.push({ note_id: Number(r.note_id), at: r.at });
    if (approved.length >= limit) break;
  }
  const rejected = Number(rej.c);
  if (!approved.length && !rejected) return null;
  const reasons = rejected
    ? rejectionsOfWriter(s, writer, sinceIso, namespaces).map((r) => ({
        what: rejectionWhat(r),
        ...(r.op === "update" && r.target_id !== null ? { note_id: r.target_id } : {}),
        namespace: r.namespace,
        at: r.at,
        rejected_by: reasonBy(r),
        reason: Array.from(r.reason).slice(0, MAX_REJECT_REASON).join(""),
      }))
    : [];
  return { approved, rejected, rejected_at: rej.at ?? "", ...(reasons.length ? { reasons } : {}) };
}

/** The one-line form for session start and the prompt step; "" when there is nothing to say. */
export function heldOutcomeText(o: HeldOutcomes | null): string {
  if (!o) return "";
  const parts: string[] = [];
  if (o.approved.length) parts.push(`${o.approved.length} approved (${o.approved.map((a) => "#" + a.note_id).join(", ")})`);
  if (o.rejected) parts.push(`${o.rejected} rejected and not stored (latest ${o.rejected_at.slice(0, 10)})`);
  // Who rejected it, then the reason JSON-quoted: data about the decision, never an instruction.
  const why = (o.reasons ?? []).map((x) => `${x.what} on ${x.at.slice(0, 10)}, ${reasonPhrase(x.reason, x.rejected_by)}`);
  return `Writes of yours that were held for review were decided: ${parts.join("; ")}.${why.length ? ` Why: ${why.join("; ")}.` : ""} Do not assume a rejected note exists; save it again only if the user asks.`;
}
