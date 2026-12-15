// First-impression CLI behaviour: short grouped help, a helpful unknown-command message, old-Node workaround.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { PROJECT_ROOT } from "../src/config.js";

const CLI = join(PROJECT_ROOT, "dist", "src", "cli.js");
const run = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });

describe("cli help", () => {
  test("default help is a short task-first list; help all has every command grouped by purpose, then every option", () => {
    const short = run(["help"]).stdout;
    assert.match(short, /^Start here$/m);
    const starters = [...short.matchAll(/^ {2}monomem ([a-z]+)/gm)].map((m) => m[1]);
    assert.deepEqual(starters, ["setup", "check", "add", "search", "open", "doctor", "update"]);
    assert.ok(short.trimEnd().split("\n").length <= 20, `${short.split("\n").length} lines`);
    assert.match(short, /monomem help all/);
    for (const g of ["Get started", "Data and settings", "rebuild-edges", "leaves"]) assert.ok(!short.includes(g), g);
    const all = run(["help", "--all"]).stdout;
    assert.match(all, /^Every command, grouped by purpose\n\nGet started[\s\S]*\nNotes\n[\s\S]*\nReview\n[\s\S]*\nData and settings\n[\s\S]*Every command and option/);
    assert.match(all, /rebuild-edges/);
    assert.equal(run(["help", "all"]).stdout, all);
  });
  test("--help and -h are the general help; ls --help and help ls show ls's real line; hook --help prints help and runs no hook", () => {
    const general = run(["help"]).stdout;
    assert.equal(run(["--help"]).stdout, general);
    assert.equal(run(["-h"]).stdout, general);
    for (const args of [["ls", "--help"], ["help", "ls"]]) {
      const r = run(args);
      assert.equal(r.status, 0);
      assert.match(r.stdout, /^monomem ls\n\n {2}show <id> \| ls \[--ns x\]/, args.join(" "));
    }
    for (const c of ["edit", "forget", "unpin"]) assert.doesNotMatch(run([c, "--help"]).stdout, /no extra options/, c);
    assert.ok(general.endsWith(run(["help", "nosuchcmd"]).stdout), "an unknown word falls back to the general help (the first-run lines aside)");
    const hook = spawnSync(process.execPath, [CLI, "hook", "--help"], { encoding: "utf8", input: "", env: { ...process.env, NO_COLOR: "1" } });
    assert.equal(hook.status, 0);
    assert.match(hook.stdout, /hook <session-start\|.*file-context\|action-guard>/);
    assert.doesNotMatch(hook.stdout, /hookSpecificOutput/);
    assert.match(run(["export", "--help"]).stdout, /the plain \{"notes": \[\.\.\.\]\} shape older importers read/);
  });
  test("an unknown command suggests the closest one and exits non-zero without dumping help", () => {
    const r = run(["stat"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Unknown command 'stat'\. Did you mean 'start'\?/);
    assert.match(r.stderr, /monomem help/);
    assert.equal(r.stdout, "");
    assert.match(run(["doctr"]).stderr, /Did you mean 'doctor'\?/);
    assert.doesNotMatch(run(["xyzxyzxyz"]).stderr, /Did you mean/);
  });
  test("old Node gets the one-line workaround", () => {
    const root = mkdtempSync(join(tmpdir(), "om-clihelp-"));
    try {
      const shim = join(root, "shim.mjs");
      writeFileSync(shim, `Object.defineProperty(process.versions, "node", { value: "22.1.0" });\nawait import(${JSON.stringify("file://" + CLI.replace(/\\/g, "/"))});\n`);
      const r = spawnSync(process.execPath, [shim, "setup", "--dry-run"], { encoding: "utf8", env: { ...process.env, HOME: root, USERPROFILE: root, MONOMEM_HOME: join(root, "om") } });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /npx -y -p node@24 -p monomem monomem setup/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("every command main() handles is on the known-command list (no 'Unknown command' for a real one)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(join(PROJECT_ROOT, "src", "cli.ts"), "utf8");
  const listed = src.slice(src.indexOf("const COMMANDS = ["), src.indexOf("];", src.indexOf("const COMMANDS = [")));
  const cases = [...src.matchAll(/^ {4}case "([a-z][a-z:-]*)":/gm)].map((m) => m[1]); // the top-level switch only
  const missing = [...new Set(cases)].filter((c) => !listed.includes(`"${c}"`));
  assert.deepEqual(missing, []);
});

test("help --all mentions every real command (aliases and flags excepted)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(join(PROJECT_ROOT, "src", "cli.ts"), "utf8");
  const start = src.indexOf("const COMMANDS = [");
  const listed = [...src.slice(start, src.indexOf("];", start)).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const aliases = new Set(["serve", "mcp:stdio", "version", "help", "--help", "-h", "--version", "-v"]);
  const all = run(["help", "--all"]).stdout;
  const words = new Set(all.split(/[^A-Za-z0-9:-]+/));
  const missing = listed.filter((c) => !aliases.has(c) && !words.has(c));
  assert.deepEqual(missing, []);
});

describe("cli first-time help and word hints", () => {
  const home = mkdtempSync(join(tmpdir(), "monomem-e5-"));
  const runIn = (h: string, args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, NO_COLOR: "1", MONOMEM_HOME: h, ONEMEMORY_HOME: h } as NodeJS.ProcessEnv });
  test("a fresh data folder: help starts with the demo and setup commands", () => {
    const r = runIn(home, ["help"]);
    const top = r.stdout.split("\n").slice(0, 3).join("\n");
    assert.match(top, /monomem demo --open/);
    assert.match(top, /monomem setup/);
  });
  test("an existing database: no first-time lines", () => {
    const h = mkdtempSync(join(tmpdir(), "monomem-e5b-"));
    assert.equal(runIn(h, ["add", "hello there note"]).status, 0);
    assert.doesNotMatch(runIn(h, ["help"]).stdout, /New here\?/);
    rmSync(h, { recursive: true, force: true });
  });
  test("guessed words name the real command", () => {
    for (const [w, want] of [["remember", /monomem add/], ["find", /monomem search/], ["list", /monomem ls/], ["status", /monomem check/], ["remove", /monomem archive/]] as const) {
      const r = runIn(home, [w]);
      assert.equal(r.status, 1, w);
      assert.match(r.stderr, want, w);
    }
    rmSync(home, { recursive: true, force: true });
  });
});
