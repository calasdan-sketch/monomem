// Outbound export formats, so a person can leave (or move a copy) with their notes in a shape other memory tools read:
//   memory-jsonl   the official MCP memory server's file: one {"type":"entity","name","entityType","observations":[...]} per line
//   mem0           a JSON list of memories: { id, memory, created_at, user_id, metadata: { title, categories, ... } }
//   basic-memory   a folder of Markdown files with front matter (title, type, permalink, tags), one file per note
// Written from our own reading of those formats (see foreign-import.ts, which reads them back; test/export-formats.test.ts
// is the round trip). Archived and replaced notes are left out. Nothing here touches the network or the database: callers pass
// the notes (the CLI pages them through Store.exportBatch with the same sensitivity ceiling as the JSON export).
// Known losses, on purpose: memory.jsonl has no place for tags (they are dropped); mem0 and basic-memory keep them; a title
// with a double quote or backslash reads back with the backslash escape in Monomem's own importer.

export interface ExportableNote {
  id: number;
  namespace: string;
  title: string;
  body: string;
  tags: string[];
  created_at: string;
  updated_at?: string;
  source?: string;
  archived_at?: string | null;
  status?: string;
}

export const EXPORT_FORMATS = ["memory-jsonl", "mem0", "basic-memory"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

const live = (notes: readonly ExportableNote[]): ExportableNote[] => notes.filter((n) => !n.archived_at && n.status !== "superseded");
const oneLine = (s: string): string => s.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();

/** Unique entity names: a title seen before (or an empty one) gets its note id. */
function uniqueNames(notes: readonly ExportableNote[]): string[] {
  const seen = new Set<string>();
  return notes.map((n) => {
    const t = oneLine(n.title);
    const name = !t || seen.has(t.toLowerCase()) ? `${t || "note"} (#${n.id})` : t;
    seen.add(name.toLowerCase());
    return name;
  });
}

export function toMcpMemoryJsonl(all: readonly ExportableNote[]): string {
  const notes = live(all);
  const names = uniqueNames(notes);
  return notes
    .map((n, i) => {
      const lines = n.body.split(/\r?\n/).map((l) => l.replace(/^\s*[-*]\s+/, "").trim()).filter(Boolean);
      return JSON.stringify({ type: "entity", name: names[i], entityType: n.namespace || "note", observations: lines.length ? lines : [oneLine(n.title)] });
    })
    .join("\n") + (notes.length ? "\n" : "");
}

export function toMem0Json(all: readonly ExportableNote[]): string {
  const list = live(all).map((n) => ({
    id: String(n.id),
    memory: n.body.trim() ? n.body : n.title,
    user_id: n.namespace,
    created_at: n.created_at,
    updated_at: n.updated_at ?? n.created_at,
    metadata: { title: n.title, namespace: n.namespace, categories: n.tags, ...(n.source ? { source: n.source } : {}) },
  }));
  return JSON.stringify(list, null, 2) + "\n";
}

const slug = (s: string, max: number): string =>
  s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");

/** Windows cannot make a folder named con, prn, aux, nul, com1-9 or lpt1-9. */
const safeFolder = (f: string): string => (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(f) ? `ns-${f}` : f);

/** `{ path, text }` per note: path is relative, lower-case ASCII, never contains ".."; the default namespace is the top folder. */
export function toBasicMemoryFiles(all: readonly ExportableNote[]): Array<{ path: string; text: string }> {
  return live(all).map((n) => {
    const folder = n.namespace && n.namespace !== "default" ? safeFolder(slug(n.namespace, 40) || "ns") : "";
    const file = `${slug(n.title, 60) || "note"}-${n.id}`;
    const tags = n.tags.map((t) => t.replace(/[,\[\]\r\n]+/g, " ").trim()).filter(Boolean);
    const front = ["---", `title: ${JSON.stringify(oneLine(n.title))}`, "type: note", `permalink: ${folder ? folder + "/" : ""}${file}`, ...(tags.length ? [`tags: [${tags.join(", ")}]`] : []), `created: ${n.created_at}`, "---", ""];
    return { path: `${folder ? folder + "/" : ""}${file}.md`, text: front.join("\n") + "\n" + n.body.replace(/\r\n?/g, "\n").replace(/\n*$/, "\n") };
  });
}
