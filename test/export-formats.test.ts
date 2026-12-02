// Outbound export formats: memory.jsonl (official MCP memory server), mem0-shape JSON, basic-memory markdown folder.
// Round trip: what we write is read back by our own importers (foreign-import.ts).
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { readBasicMemory, readMcpMemory, readMem0 } from "../src/foreign-import.js";
import { toBasicMemoryFiles, toMcpMemoryJsonl, toMem0Json, type ExportableNote } from "../src/export-formats.js";

const note = (o: Partial<ExportableNote> & { id: number; title: string; body: string }): ExportableNote => ({ namespace: "default", tags: [], created_at: "2026-11-01T10:00:00.000Z", ...o });
const NOTES: ExportableNote[] = [
  note({ id: 1, title: "Deploy target", body: "Staging is on port 8443.\nUse the blue pool.", tags: ["infra", "deploy"] }),
  note({ id: 2, title: "Deploy target", body: "A second note with the same title." }),
  note({ id: 3, title: "Uses: colons & more", body: "Plain body.", namespace: "proj-a" }),
  note({ id: 4, title: "Archived one", body: "gone", archived_at: "2026-11-02T00:00:00.000Z" }),
];

test("memory.jsonl: one entity per live note; titles stay unique; read back by the mcp-memory importer with the same text", () => {
  const out = toMcpMemoryJsonl(NOTES);
  const lines = out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 3, "archived notes are left out");
  assert.ok(lines.every((l) => l.type === "entity" && Array.isArray(l.observations)));
  assert.equal(new Set(lines.map((l) => l.name)).size, 3, "the duplicate title gets its id");
  const dir = mkdtempSync(join(tmpdir(), "mm-exp-"));
  writeFileSync(join(dir, "memory.jsonl"), out);
  const back = readMcpMemory(join(dir, "memory.jsonl"));
  assert.equal(back.length, 3);
  assert.match(back[0].body, /Staging is on port 8443\./);
  assert.match(back[0].body, /Use the blue pool\./);
  assert.equal(back[0].title, "Deploy target");
  rmSync(dir, { recursive: true, force: true });
});

test("mem0 shape: a list of memories with metadata; read back by the mem0 importer", () => {
  const out = toMem0Json(NOTES);
  const list = JSON.parse(out);
  assert.equal(list.length, 3);
  assert.equal(list[0].memory, "Staging is on port 8443.\nUse the blue pool.");
  assert.deepEqual(list[0].metadata.categories, ["infra", "deploy"]);
  assert.equal(list[0].metadata.title, "Deploy target");
  const dir = mkdtempSync(join(tmpdir(), "mm-exp-"));
  writeFileSync(join(dir, "m.json"), out);
  const back = readMem0(join(dir, "m.json"));
  assert.equal(back.length, 3);
  assert.equal(back[0].body, "Staging is on port 8443.\nUse the blue pool.");
  assert.ok(back[0].tags.includes("category:infra"));
  rmSync(dir, { recursive: true, force: true });
});

test("basic-memory folder: one markdown file per note, front matter, unsafe titles made safe; read back by the basic-memory importer", () => {
  const files = toBasicMemoryFiles(NOTES);
  assert.equal(files.length, 3);
  assert.ok(files.every((f) => /^[a-z0-9._-]+(\/[a-z0-9._-]+)*\.md$/.test(f.path) && !f.path.includes("..")), files.map((f) => f.path).join(","));
  assert.ok(files.some((f) => f.path.startsWith("proj-a/")));
  const dir = mkdtempSync(join(tmpdir(), "mm-exp-"));
  for (const f of files) {
    const p = join(dir, ...f.path.split("/"));
    spawnSync(process.execPath, ["-e", "require('fs').mkdirSync(require('path').dirname(process.argv[1]),{recursive:true})", p]);
    writeFileSync(p, f.text);
  }
  const back = readBasicMemory(dir);
  assert.equal(back.length, 3);
  const first = back.find((b) => b.body.includes("Staging"))!;
  assert.equal(first.title, "Deploy target");
  assert.equal(first.body, "Staging is on port 8443.\nUse the blue pool.");
  assert.ok(first.tags.includes("infra") && first.tags.includes("deploy"));
  assert.equal(back.find((b) => b.body === "Plain body.")!.title, 'Uses: colons & more');
  rmSync(dir, { recursive: true, force: true });
});

test("basic-memory: Windows reserved folder names get an ns- prefix", () => {
  const files = toBasicMemoryFiles([note({ id: 9, title: "x", body: "b", namespace: "con" }), note({ id: 10, title: "y", body: "b", namespace: "COM1" }), note({ id: 11, title: "z", body: "b", namespace: "console" })]);
  assert.deepEqual(files.map((f) => f.path.split("/")[0]), ["ns-con", "ns-com1", "console"]);
});
