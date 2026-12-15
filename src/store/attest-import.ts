// Import side of export attestations (attest.ts): the record an imported note's signature is checked against, and what an
// older attestation does NOT vouch for. Moved out of Store.importNotes (store.ts is at its size limit).
//
// A v3 attestation signs the whole exported record, so a verified v3 note is taken as it is. A v1 or v2 attestation
// (older exports, which old backups still are) does not cover the sensitivity label, confidence, the replaced-by link or
// the history. Such a note still imports as verified (its content and writer are signed), but those fields are claims:
//  - sensitivity: the stricter of the claimed label and the default ("internal"), so an edited file cannot pass a label
//    below the default off as verified (private -> internal is NOT detected: MONOMEM_ATTEST_MIN_VERSION=3 closes that); a claimed "private" is kept (raising a label is never the dangerous direction);
//  - superseded_by / superseded_at: the replaced-by link is not made (the note stays archived, as for a link to a note
//    that is not in the file), so an edited file cannot point a verified note at another note as its replacement;
//  - history and confidence: imported exactly as for every import, as claims (history entries are `imported` with a
//    `claimed_writer`; the confidence is recorded as claimed by the importer), never as signed facts.
// Unverified notes are unchanged: the whole note is flagged imported_unverified.

import {
  ATTEST_FULL_VERSION,
  verifyRecord,
  type TrustedAttester,
  type VerifyContext,
  type VerifyResult,
} from "../attest.js";
import { DEFAULT_SENSITIVITY, parseSensitivity, sensitivityRank } from "../sensitivity.js";
import type { ImportNote } from "../store.js";

type OwnKey = { keyId: string; publicKey: string; serverId: string } | null;

/** Check one imported note's attestation against the payload as received. */
export function verifyImported(note: ImportNote, trusted: ReadonlyMap<string, TrustedAttester>, own: () => OwnKey, ctx: VerifyContext): VerifyResult {
  const tags = Array.isArray(note.tags) ? note.tags : [];
  if (note.attestation === undefined || note.attestation === null) return { ok: false, reason: "no attestation" };
  if (typeof note.id !== "number" || typeof note.title !== "string") return { ok: false, reason: "malformed attestation" };
  return verifyRecord(
    note.attestation,
    {
      id: note.id,
      namespace: typeof note.namespace === "string" ? note.namespace : "",
      title: note.title,
      body: typeof note.body === "string" ? note.body : "",
      tags,
      written_by: typeof note.written_by === "string" ? note.written_by : "",
      created_by: typeof note.created_by === "string" ? note.created_by : "",
      updated_at: typeof note.updated_at === "string" ? note.updated_at : "",
      attested_writer: typeof note.attested_writer === "string" ? note.attested_writer : "",
      attested_by: typeof note.attested_by === "string" ? note.attested_by : "",
      merged_from_writers: Array.isArray(note.merged_from_writers) ? note.merged_from_writers.filter((x) => typeof x === "string") : [],
      created_at: typeof note.created_at === "string" ? note.created_at : "",
      source: typeof note.source === "string" ? note.source : "",
      expires_at: typeof note.expires_at === "string" ? note.expires_at : null,
      archived_at: typeof note.archived_at === "string" ? note.archived_at : null,
      rev: typeof note.rev === "number" ? note.rev : 0,
      // v3: the raw values, exactly as the file has them (v3Fields in attest.ts makes them canonical).
      sensitivity: note.sensitivity,
      confidence: note.confidence,
      superseded_by: note.superseded_by,
      superseded_at: note.superseded_at,
      history: note.history,
    },
    trusted,
    own,
    ctx
  );
}

/** True when a verified attestation is older than v3, so it does not cover label, confidence, replaced-by link or history. */
export function partlyCovered(verdict: VerifyResult): boolean {
  return verdict.ok && verdict.attester.v < ATTEST_FULL_VERSION;
}

/**
 * The note to import for a verified attestation older than v3: the label is at least the default, and the replaced-by link
 * is left out (see the file comment). Any other note is returned unchanged. A label the code does not know is kept as
 * claimed, so the write refuses it exactly as before.
 */
export function clampUncovered(note: ImportNote, verdict: VerifyResult): ImportNote {
  if (!partlyCovered(verdict)) return note;
  const out: ImportNote = { ...note };
  // Read the label the way the write will (" PUBLIC" is public). None at all is left to the write, which gives the default.
  const claimed = parseSensitivity(note.sensitivity);
  if (claimed && sensitivityRank(claimed) < sensitivityRank(DEFAULT_SENSITIVITY)) out.sensitivity = DEFAULT_SENSITIVITY;
  delete out.superseded_by;
  delete out.superseded_at;
  return out;
}
