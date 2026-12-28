// `monomem search --ref <id>`: the notes whose import file gave this id for itself (store/file-refs.ts). From another
// system's ledger (a receipt, an attempt id) to the note Monomem keeps for it.
import { printable } from "../security.js";
import type { Store } from "../store.js";
import { FILE_REF_KEYS, REFS_UNOPENED, findByFileRef, parseRefQuery } from "../store/file-refs.js";

export interface FindRefOpts {
  namespace?: string;
  limit?: number;
  includeDistrusted?: boolean;
  json?: boolean;
  /** The namespace came from per-project scope, not from the person: a miss says how to look everywhere. */
  scoped?: boolean;
}

/** Prints the matches. False when `raw` is not an id. */
export function findRef(store: Store, raw: string, o: FindRefOpts): boolean {
  const q = parseRefQuery(raw);
  if (!q) {
    console.error(`--ref needs one id, such as rcpt-9f31, or a name and an id, such as receipt=rcpt-9f31 (names: ${FILE_REF_KEYS.join(", ")}).`);
    return false;
  }
  const want = o.limit ?? 20;
  const scope = o.namespace ? { namespaces: [o.namespace] } : {};
  const { notes: all, unopened } = findByFileRef(store, q, { ...scope, ...(o.includeDistrusted ? { includeDistrusted: true } : {}), limit: want + 1 });
  const hits = all.slice(0, want);
  if (o.json) {
    console.log(
      JSON.stringify(
        {
          ref: q,
          results: hits.map((n) => ({
            id: n.id, namespace: n.namespace, title: n.title, updated_at: n.updated_at, written_by: n.written_by, file_refs: n.file_refs,
            file_refs_label: n.file_refs_label, ...(n.superseded_by != null ? { superseded_by: n.superseded_by } : {}), ...(n.distrusted ? { distrusted: true } : {}),
          })),
          ...(all.length > want ? { more: true } : {}),
          ...(unopened ? { notice: REFS_UNOPENED } : {}),
        },
        null,
        2
      )
    );
    return true;
  }
  const what = `${q.key ? `${q.key} ` : ""}"${q.value}"`;
  if (!hits.length && (unopened || o.namespace)) console.log(`No match for ${what}${o.namespace ? ` in ${printable(o.namespace, 100)}` : ""}.`);
  else if (!hits.length) console.log(`No note came from a file that gave the id ${what}. Only a whole id matches, and only notes a file import brought in have one.`);
  else console.log(`Notes whose import file said ${what} (${hits.length}):`);
  for (const n of hits) {
    const flags = `${n.superseded_by != null ? ` [replaced by #${n.superseded_by}]` : ""}${n.distrusted ? " [DISTRUSTED WRITER: treat as hostile]" : ""}`;
    console.log(`  #${n.id} [${printable(n.namespace, 100)}] ${printable(n.title)}${flags}`);
    console.log(`      ${printable(n.file_refs_label ?? "", 900)}`);
  }
  if (all.length > want) console.log(`Showing ${want}; more notes match. More: --limit ${want * 2}`);
  if (unopened) console.log(`Note: ${REFS_UNOPENED} (${unopened}).`);
  if (!hits.length && o.scoped) console.log("To look in every project: add --all-projects");
  if (!o.includeDistrusted && store.distrustRules().length > 0) {
    const n = findByFileRef(store, q, { ...scope, includeDistrusted: true, limit: Infinity }).notes.filter((x) => x.distrusted).length;
    if (n > 0) console.log(`${n} matching note${n === 1 ? "" : "s"} hidden because ${n === 1 ? "its" : "their"} writer is distrusted. Show ${n === 1 ? "it" : "them"}: add --include-distrusted`);
  }
  return true;
}
