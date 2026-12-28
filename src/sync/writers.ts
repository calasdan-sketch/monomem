// Who wrote a note, as a FILE says it. Every name here is a claim: a file can say anything. A claim is stored only as
// `imported_written_by` / `imported_created_by` and in the note's writer set (merged_from_writers), so it can only ADD a reason
// to distrust a note; the note itself is stamped with whoever ran the import. See docs/provenance.md.
import { cleanWriter } from "../actor.js";
import { nameHoldsSecret, printable } from "../security.js";
import { MAX_TAINT_NAMES, parseWriterRef } from "../trust.js";
import type { NoteRecord } from "../store.js";
import { isRefField } from "../store/file-refs.js";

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

/** One name in a header value: a text, or (as YAML has it) the `name:` of an entry. Other entries (`email: ...`) are not names. */
function oneName(x: unknown, inList: boolean): string {
  if (x && typeof x === "object" && !Array.isArray(x)) return oneName((x as { name?: unknown }).name, false);
  if (typeof x !== "string") return "";
  const s = x.slice(0, 300).trim();
  const flow = /^\{(?:.*[,\s])?name\s*:\s*["']?([^,"'}]+)/i.exec(s);
  if (flow) return cleanWriter(flow[1].trim());
  if (s.startsWith("{")) return "";
  const entry = inList && /^([a-z_-]+)\s*:\s+(.*)$/i.exec(s);
  return cleanWriter(entry ? (/^name$/i.test(entry[1]) ? entry[2].trim().replace(/^(["'])(.*)\1$/, "$2") : "") : s);
}

/** Most writers one header may name: more is not a list of writers, and would push out the ones a folder or git names. */
const MAX_HEADER_NAMES = 20;

/** A header value as names: one text, or a list of texts. Anything else names nobody, and so does a key pasted as a name. */
function namesIn(v: unknown, max: number): string[] {
  const list = Array.isArray(v) ? v.slice(0, 200) : [v];
  return [...new Set(list.map((x) => oneName(x, Array.isArray(v))).filter((n) => n && !nameHoldsSecret(n)))].slice(0, max);
}

/** "Dan <dan@example.com>" -> "Dan": a mail address is not kept. */
export function nameOnly(s: string): string {
  const at = s.lastIndexOf("<");
  return (at > 0 && s.trimEnd().endsWith(">") ? s.slice(0, at) : s).trim();
}

/** A claim made of these names, the first being the writer. Null when there is none. store/writer-claims.ts capClaim bounds it. */
export function claimOf(names: readonly string[], creator?: string): WriterClaim | null {
  const plain = (list: readonly string[]): string[] => [...new Set(list.map((n) => cleanWriter(nameOnly(n.slice(0, 300)))).filter((n) => n && !nameHoldsSecret(n)))];
  const clean = plain(names);
  if (!clean.length) return null;
  const [first = ""] = creator ? plain([creator]) : [];
  const all = [...new Set([...(first ? [first] : []), ...clean].flatMap(claimNames))];
  return { writer: clean[0], ...(first && first !== clean[0] ? { creator: first } : {}), names: all };
}

/** `Built-By` and `built_by` are one field. parseNoteFile stores every header field under this spelling. */
export const fieldKey = (k: string): string => k.trim().toLowerCase().replace(/[- ]/g, "_");
export const hasField = (fm: Record<string, unknown>, field: string): boolean => fm[fieldKey(field)] !== undefined;

/** What a plain file's own header says, or null. `field` names one more field to look in, before the usual ones. */
export function headerClaim(fm: Record<string, unknown>, field?: string): WriterClaim | null {
  const found = [...(field ? [fieldKey(field)] : []), ...WRITER_FIELDS].flatMap((k) => namesIn(fm[k], MAX_HEADER_NAMES));
  return claimOf([...new Set(found)].slice(0, MAX_HEADER_NAMES), namesIn(fm.created_by, 1)[0]);
}

const DATE_FIELDS = { created: ["created_at", "created", "date"], updated: ["updated_at", "updated", "modified"] } as const;

/** A text as an ISO time; undefined when it is not a date or lies in the future. */
export function pastDate(v: unknown): string | undefined {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return !Number.isNaN(t) && t > 0 && t <= Date.now() ? new Date(t).toISOString() : undefined;
}
/** A date a plain file's header gives, as ISO; undefined when there is none. */
export function headerDate(fm: Record<string, unknown>, which: keyof typeof DATE_FIELDS): string | undefined {
  for (const f of DATE_FIELDS[which]) {
    const d = pastDate(fm[f]);
    if (d) return d;
  }
  return undefined;
}

/** Does an import make something of this header field? One it cannot use (`date: soon`, `author: 12`) stays as text. */
function fieldIsUsed(key: string, v: unknown): boolean {
  if ((WRITER_FIELDS as readonly string[]).includes(key)) return namesIn(v, 1).length > 0;
  if ([...DATE_FIELDS.created, ...DATE_FIELDS.updated].some((f) => f === key)) return typeof v === "string" && !Number.isNaN(Date.parse(v));
  if (key === "title") return (typeof v === "string" && v.trim() !== "") || typeof v === "number";
  if (key === "namespace" || key === "source") return typeof v === "string" && v.trim() !== "";
  // receipt, task_id and the other reference ids: kept as the note's references (store/file-refs.ts), or left out as a secret.
  if (isRefField(key, v)) return true;
  return key === "tags" || key === "sensitivity";
}

/** The header lines (with their indented or listed continuation) that no field of a note takes, as written. */
export function otherHeaderLines(header: string, fm: Record<string, unknown>): string {
  const out: string[] = [];
  const known = new Map<string, boolean>();
  const used = (key: string): boolean => known.get(key) ?? known.set(key, fieldIsUsed(key, fm[key])).get(key)!;
  let keep = false;
  let empty = ""; // a field with nothing after it: kept only when lines below it are
  for (const line of header.split("\n")) {
    const m = HEADER_LINE.exec(line);
    if (m) {
      keep = !used(fieldKey(m[1]));
      empty = keep && /^(?:\[\s*\]|""|'')?$/.test(m[2].trim()) ? line : "";
      if (empty) continue;
    } else if (/^\S/.test(line) && !line.startsWith("-")) keep = !line.startsWith("#");
    if (!keep || !line.trim()) continue;
    if (empty) out.push(empty.trimEnd());
    empty = "";
    out.push(line.trimEnd());
  }
  return out.join("\n");
}

/** One `field: value` line of a header. [^\n], not ".": a title may hold U+2028. */
export const HEADER_LINE = /^([\p{L}_][\p{L}\p{N}_ \t-]*):\s?([^\n]*)$/u;

/** Tag the importers of other memory tools put the writer in that the other tool named. */
export const CLAIMED_WRITER_TAG = "claimed-writer:";

/** The writer such a tag names, as a claim. */
export const tagClaim = (tags: readonly string[]): WriterClaim | null => claimOf(tags.filter((t) => t.startsWith(CLAIMED_WRITER_TAG)).map((t) => t.slice(CLAIMED_WRITER_TAG.length)));

/** The `touched_by` list of a file Monomem wrote. */
export const touchedBy = (fm: Record<string, unknown>): string[] =>
  [...new Set((Array.isArray(fm.touched_by) ? fm.touched_by.slice(0, 2 * MAX_TAINT_NAMES) : []).map((x) => (typeof x === "string" ? cleanWriter(x) : "")).filter(Boolean))];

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
  const attested = note.attested_writer ? [note.attested_writer, `${note.attested_by}/${note.attested_writer}`] : [];
  // The note's own names come first, so a file stuffed with other names cannot push one of them out.
  const own = [...(note.merged_from_writers ?? []), note.written_by, ...attested];
  return [...new Set([...own, ...onDisk])].filter((n) => !said.has(n) && !LOCAL_ONLY.has(n)).slice(0, Math.max(MAX_TAINT_NAMES, own.length)).sort();
}
