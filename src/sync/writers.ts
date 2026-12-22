// Who wrote a note, as a FILE says it. Every name here is a claim: a file can say anything. A claim is stored only as
// `imported_written_by` / `imported_created_by` and in the note's writer set (merged_from_writers), so it can only ADD a reason
// to distrust a note; the note itself is stamped with whoever ran the import. See docs/provenance.md.
import { cleanWriter } from "../actor.js";
import { printable } from "../security.js";
import { MAX_TAINT_NAMES, parseWriterRef } from "../trust.js";
import type { NoteRecord } from "../store.js";

/** What a file (its header, its folder, its git history or the person importing it) says about its writers. */
export interface WriterClaim {
  /** Who wrote it last (one name). */
  writer: string;
  /** Who wrote it first, when the file says so separately. */
  creator?: string;
  /** Every name to add to the note's writer set. */
  names: string[];
}

/** Header fields a plain file may name its writer in, first match wins. Files Monomem wrote use only `origin_writer` and `touched_by`. */
export const WRITER_FIELDS = ["origin_writer", "written_by", "writer", "author", "authors", "agent", "created_by"] as const;

/** The names one claimed writer stands for: the whole value (a writer id) and its label part. */
export function claimNames(raw: string): string[] {
  const ref = parseWriterRef(raw.trim().slice(0, 300));
  return [...new Set([ref.serverId ? `${ref.serverId}/${ref.label}` : ref.label, ref.label].filter(Boolean))];
}

/** A header value as names: one text, or a list of texts. Anything else names nobody. */
function namesIn(v: unknown): string[] {
  const list = Array.isArray(v) ? v : [v];
  return [...new Set(list.filter((x): x is string => typeof x === "string").map((x) => cleanWriter(x.slice(0, 300))).filter(Boolean))].slice(0, MAX_TAINT_NAMES);
}

/** A claim made of these names, the first being the writer. Null when there is none. */
export function claimOf(names: readonly string[], creator?: string): WriterClaim | null {
  const clean = namesIn([...names]);
  if (!clean.length) return null;
  const first = creator ? cleanWriter(creator) : "";
  const all = [...new Set([...clean, ...(first ? [first] : [])].flatMap(claimNames))].slice(0, MAX_TAINT_NAMES);
  return { writer: clean[0], ...(first && first !== clean[0] ? { creator: first } : {}), names: all };
}

const fieldKey = (k: string): string => k.trim().toLowerCase().replace(/-/g, "_");

/** What a plain file's own header says, or null. `field` names one more field to look in, before the usual ones. */
export function headerClaim(fm: Record<string, unknown>, field?: string): WriterClaim | null {
  const byKey = new Map(Object.entries(fm).map(([k, v]) => [fieldKey(k), v]));
  const found = [...(field ? [fieldKey(field)] : []), ...WRITER_FIELDS].map((k) => namesIn(byKey.get(k))).filter((n) => n.length);
  return claimOf(found.flat(), namesIn(byKey.get("created_by"))[0]);
}

/** Tag the importers of other memory tools put the writer in that the other tool named. */
export const CLAIMED_WRITER_TAG = "claimed-writer:";

/** The writer such a tag names, as a claim. */
export const tagClaim = (tags: readonly string[]): WriterClaim | null => claimOf(tags.filter((t) => t.startsWith(CLAIMED_WRITER_TAG)).map((t) => t.slice(CLAIMED_WRITER_TAG.length)));

/** The `touched_by` list of a file Monomem wrote. */
export const touchedBy = (fm: Record<string, unknown>): string[] => namesIn(fm.touched_by);

/** `monomem show`: who the imported file said wrote the note, and who else touched it. No line for a note written here by one writer. */
export function claimLines(n: NoteRecord): string[] {
  const out: string[] = [];
  const said = new Set([n.written_by, n.writer_id ?? ""]);
  if (n.imported_written_by) {
    for (const x of claimNames(n.imported_written_by)) said.add(x);
    const label = printable(parseWriterRef(n.imported_written_by).label, 80);
    const first = n.imported_created_by && n.imported_created_by !== n.imported_written_by ? `; first written by ${printable(parseWriterRef(n.imported_created_by).label, 80)}` : "";
    for (const x of n.imported_created_by ? claimNames(n.imported_created_by) : []) said.add(x);
    out.push(`original writer: ${label}${first} (claimed by the import, not proof)`);
  }
  const others = (n.merged_from_writers ?? []).filter((x) => !said.has(x) && !LOCAL_ONLY.has(x));
  if (others.length) out.push(`also touched by: ${others.slice(0, 10).map((x) => printable(x, 80)).join(", ")}${others.length > 10 ? `, and ${others.length - 10} more` : ""}`);
  return out;
}

/** Operator and server stamps: they say nothing about an agent, and every computer has its own. */
const LOCAL_ONLY = new Set(["", "cli", "server"]);

/**
 * The names a note's file carries in `touched_by`: everyone in its writer set, besides the writer the file already names. Names
 * already in the file on disk stay, so two computers that each know a different name end with the same list and stop rewriting it.
 */
export function touchedNames(note: NoteRecord, originWriter: string, foreign: boolean, onDisk: readonly string[] = []): string[] {
  // On a note of another computer, created_by is only who ran the import here; whoever edited it here since is a name of its own.
  const importer = foreign ? note.created_by : "";
  const said = new Set([...claimNames(originWriter), importer]);
  return [...new Set([...(note.merged_from_writers ?? []), note.written_by, ...onDisk])].filter((n) => !said.has(n) && !LOCAL_ONLY.has(n)).sort().slice(0, MAX_TAINT_NAMES);
}
