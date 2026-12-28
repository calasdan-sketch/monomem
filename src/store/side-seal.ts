// `monomem encrypt enable` and `disable` for the side tables whose text is sealed at rest: the reasons given when a held
// write was rejected (and the key of their hashes), the reasons agents gave when they flagged a note, the evidence a
// writer cited, and the reference ids an import file named (store/file-refs.ts). Called by Store.encryptAll / decryptAll inside their write transaction, so it all happens with the note
// bodies or not at all.
//
// A value that does not open with the key at `disable` (damaged, or sealed with another key) would be lost for good once
// the key file is gone, so the disable stops and says so, and nothing changes. No other key file is a way out: the notes
// open with this one, and a single key file has to open everything. So the choices are to keep encryption on, or
// `encrypt disable --drop-unreadable` (a person at a terminal types yes: cli.ts), which replaces each such value with a
// line saying it was lost (and records that in the audit log). A note's own text is never dropped: a body that does not
// open always stops the disable.
// Free functions over the Store. Imports `type { Store }` only.

import type { Store } from "../store.js";
import { ValidationError } from "../errors.js";
import { sealRejections } from "./rejections.js";
import { sealFlagReasons } from "./flags.js";
import { sealEvidence } from "./evidence.js";
import { sealFileRefs } from "./file-refs.js";

/** A sealed value that did not open at `disable`: what it is, and how to replace it with `lost` (--drop-unreadable). */
export interface Unopened {
  what: "rejection reason" | "rejection hash key" | "flag reason" | "evidence list" | "file reference list";
  drop: (lost: string) => void;
}

/** What a value that did not open is replaced with by `encrypt disable --drop-unreadable`. */
export const LOST_TEXT = "[lost: it did not open with the key when encryption was turned off]";

const counted = (u: Unopened[]): string => {
  const n = new Map<string, number>();
  for (const x of u) n.set(x.what, (n.get(x.what) ?? 0) + 1);
  return [...n].map(([what, c]) => `${c} ${what}${c === 1 ? "" : "s"}`).join(", ");
};

/** Seal (on) or open (off) every side table. Throws ValidationError at `disable` when a value does not open, unless `dropUnreadable`. */
export function sealSideTables(s: Store, key: Buffer, on: boolean, dropUnreadable = false): void {
  const unopened: Unopened[] = [];
  sealRejections(s, key, on, unopened);
  sealFlagReasons(s, key, on, unopened);
  sealEvidence(s, key, on, unopened);
  sealFileRefs(s, key, on, unopened);
  if (!unopened.length) return;
  if (!dropUnreadable) {
    // No other key file helps: one key file has to open these together with the notes, and the notes open with this one.
    throw new ValidationError(
      `nothing was changed: ${counted(unopened)} did not open with this store's key (damaged, or sealed with another key). ` +
        "No key file can open them together with the notes, so the choices are: keep encryption on (they stay as they are), " +
        "or run `monomem encrypt disable --drop-unreadable` in a terminal, which replaces them with a line saying they were lost " +
        "(file references are removed) and goes on. A note's text is never dropped."
    );
  }
  for (const u of unopened) u.drop(LOST_TEXT);
  s.audit({ op: "encrypt-disable-dropped", detail: counted(unopened) });
}
