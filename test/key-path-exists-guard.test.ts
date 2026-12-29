// existsSync() says "no file" on ANY error, so a key file that is there but cannot be read (held for a moment by another
// program, no permission, a link to a drive that is not connected) read as "no key". That stored notes in plain text on
// an encrypted store and let `encrypt enable`, a git sync or a backup act as if encryption were off, up to a new key
// written over the one that opens the notes. This file fails when existsSync() is called on a key path again anywhere
// in src/. Use statKeyFile, readKeyFile, keyFilePresent, keyFileState or encryptionEnabled (src/crypto.ts) instead.
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "src");

function srcFiles(dir = SRC, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? srcFiles(join(dir, e.name), `${prefix}${e.name}/`) : e.name.endsWith(".ts") ? [`${prefix}${e.name}`] : []
  );
}

/** What names a key file: the resolver, the file name, and the names this code base gives a key path. */
const KEY_PATH = /keyPath\(|KEY_FILENAME|syncKeyPath|\bkp\b|\bkeyFile\b|\brealKey\b|\bseedKey\b|\bsyncKey\b|["'`/]\.key\b|\.sync-key/;

/** Every existsSync(...) call in `text` whose argument names a key file: "line: call". */
function keyPathExistsCalls(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\bexistsSync\(/g)) {
    let depth = 1;
    let i = m.index! + m[0].length;
    const start = i;
    while (i < text.length && depth > 0) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      i++;
    }
    const arg = text.slice(start, i - 1);
    if (KEY_PATH.test(arg)) out.push(`${text.slice(0, m.index).split("\n").length}: existsSync(${arg})`);
  }
  return out;
}

test("the check sees an existsSync on a key path, and only there", () => {
  assert.equal(keyPathExistsCalls("if (existsSync(keyPath(dir))) x();").length, 1);
  assert.equal(keyPathExistsCalls("const there = existsSync(\n  join(dataDir, \".sync-key\")\n);").length, 1);
  assert.equal(keyPathExistsCalls("if (fs.existsSync(kp)) y();").length, 1);
  assert.equal(keyPathExistsCalls("if (existsSync(join(data, KEY_WARNED)) && existsSync(dbPath + \"-wal\")) z();").length, 0);
});

test("no existsSync() on a key path in src/ (a key file that cannot be read is never \"no key\")", () => {
  const found = srcFiles().flatMap((f) => keyPathExistsCalls(readFileSync(join(SRC, f), "utf8")).map((c) => `src/${f}:${c}`));
  assert.deepEqual(found, [], `existsSync() on a key path says "no key" for a file that is there but cannot be read; use statKeyFile, keyFilePresent or encryptionEnabled (src/crypto.ts):\n${found.join("\n")}`);
});
