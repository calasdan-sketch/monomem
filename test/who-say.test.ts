// `monomem who`, `monomem say`, `monomem tail` (real CLI, throwaway data folder).
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PROJECT_ROOT } from "../src/config.js";
import { whoLines } from "../src/cli/chats.js";

const CLI = join(PROJECT_ROOT, "dist", "src", "cli.js");
const home = mkdtempSync(join(tmpdir(), "monomem-who-"));
const run = (args: string[]) =>
  spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NO_COLOR: "1", MONOMEM_HOME: home, ONEMEMORY_HOME: home, MONOMEM_AUDIT_LOG: join(home, "audit.log") } as NodeJS.ProcessEnv,
  });

test("whoLines: counts and labels, or a plain empty message", () => {
  assert.match(whoLines([])[0], /No chat has written/);
  const l = whoLines([{ actor: "cursor@b21c", written_by: "stdio:cursor", n: 3, last: new Date(Date.now() - 120_000).toISOString() }]);
  assert.match(l.join("\n"), /cursor@b21c\s+3 changes\s+last 2m ago/);
});

test("say writes a broadcast note that expires, as the cli writer; who lists it; an empty say is refused", () => {
  const r = run(["say", "use the staging DB today"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Said #1/);
  const shown = run(["show", "1"]).stdout;
  assert.match(shown, /broadcast/);
  assert.match(shown, /written by: cli/);
  assert.match(run(["who"]).stdout, /cli\s+1 change/);
  assert.equal(run(["say"]).status, 1);
  assert.match(run(["help", "--all"]).stdout, /say "<one line>"/);
  rmSync(home, { recursive: true, force: true });
});
