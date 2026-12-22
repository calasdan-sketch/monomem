// What `import --dir --keep-files` (importers/folder.ts) remembers about a folder it only read: path -> the note each file became.
// The sync folder import (sync.ts) looks here too, so it does not bring those files in a second time or write into them.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { normDir } from "../git-trail.js";
import type { Store } from "../store.js";

/**
 * What one file became: the note's id (minus the held write's id while it is only held), the file's text hash when it was last
 * looked at, and the text hash the file and the note last had in common. `hold`: the held write with the file's newer text.
 */
export type FolderMapEntry = [id: number, file: string, base: string, hold?: number];
/** By path relative to the folder, "/" between folders. */
export type FolderMap = Record<string, FolderMapEntry>;

export const folderMapKey = (dir: string): string => `import_folder:${createHash("sha256").update(normDir(realpathSync(dir))).digest("hex").slice(0, 16)}`;

export function readFolderMap(store: Store, key: string): FolderMap {
  const out = Object.create(null) as FolderMap;
  try {
    for (const [k, e] of Object.entries(JSON.parse(store.getMeta(key) ?? "{}") as Record<string, unknown>)) {
      if (Array.isArray(e) && typeof e[0] === "number" && typeof e[1] === "string" && typeof e[2] === "string") out[k] = e as FolderMapEntry;
    }
  } catch {
    /* damaged: files are matched by their text instead */
  }
  return out;
}
