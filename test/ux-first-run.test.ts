// First-run and upgrade experience (2026-12): doctor on a folder with no database says "not set up yet" and the next step;
// setup prints numbered progress and ends with the exact sentence to say; after an upgrade, an app that still starts the
// older copy hands its call to the newer one instead of answering nothing (setup --pin keeps an exact install).
import "./setup-env.js";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { PROJECT_ROOT, PACKAGE_VERSION } from "../src/config.js";
import { SCHEMA_VERSION } from "../src/store.js";
import { compareVersions, handOffTarget, ownedByMe, whyUnsafe, readInstalls, recordInstall, setPinned, INSTALLS_FILE, type Install } from "../src/newer-install.js";
import { TRY_LINE } from "../src/setup/progress.js";

const CLI = join(PROJECT_ROOT, "dist", "src", "cli.js");

function sandbox(): { dir: string; data: string; env: NodeJS.ProcessEnv; run: (args: string[], input?: string, extra?: NodeJS.ProcessEnv) => ReturnType<typeof spawnSync> } {
  const dir = mkdtempSync(join(tmpdir(), "ux-first-run-"));
  const data = join(dir, "data");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, APPDATA: join(dir, "AppData", "Roaming"), LOCALAPPDATA: join(dir, "AppData", "Local"),
    XDG_CONFIG_HOME: join(dir, ".config"), XDG_DATA_HOME: join(dir, ".local", "share"), MONOMEM_HOME: data, NO_COLOR: "1", MONOMEM_TOKEN: "t".repeat(40),
  };
  return { dir, data, env, run: (args, input = "", extra = {}) => spawnSync(process.execPath, ["--no-warnings", CLI, ...args], { env: { ...env, ...extra }, cwd: dir, input, encoding: "utf8", timeout: 120_000 }) };
}

describe("upgrades just work: the install list and the hand-off", () => {
  const me = { version: "1.10.0", schema: 23 };
  const inst = (version: string, schema: number, command = "/usr/bin/node", args = ["/c.js"]): Install => ({ version, schema, command, args, at: "2026-12-15T00:00:00Z" });

  test("compareVersions orders x.y.z numerically", () => {
    assert.equal(compareVersions("1.10.0", "1.9.9"), 1);
    assert.equal(compareVersions("1.10.0", "1.10.0"), 0);
    assert.equal(compareVersions("2.0.0", "10.0.0"), -1);
  });

  test("recordInstall writes one entry per version, only into an existing folder, only when something changed", () => {
    const dir = mkdtempSync(join(tmpdir(), "ux-installs-"));
    try {
      assert.equal(recordInstall(join(dir, "missing"), { ...me, command: "/n", args: ["/a.js"] }), false, "never creates the data folder");
      assert.equal(existsSync(join(dir, "missing")), false);
      assert.equal(recordInstall(dir, { ...me, command: "/n", args: ["/a.js"] }), true);
      assert.equal(recordInstall(dir, { ...me, command: "/n", args: ["/a.js"] }), false, "the same copy again: no write");
      assert.equal(recordInstall(dir, { ...me, command: "/n", args: ["/b.js"] }), true, "the same version from another place replaces it");
      for (const v of ["1.11.0", "1.12.0", "1.13.0", "1.14.0", "1.15.0"]) recordInstall(dir, { version: v, schema: 24, command: "/n", args: ["/x.js"] });
      const f = readInstalls(dir);
      assert.deepEqual(f.installs.map((i) => i.version), ["1.15.0", "1.14.0", "1.13.0", "1.12.0", "1.11.0"], "the newest five are kept");
      writeFileSync(join(dir, INSTALLS_FILE), "not json");
      assert.deepEqual(readInstalls(dir).installs, [], "a damaged file reads as empty");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handOffTarget: only when the database is newer than this copy reads, to the newest launchable copy that reads it", () => {
    const yes = (): boolean => true;
    const f = { installs: [inst("1.11.0", 24), inst("1.12.0", 25), inst("1.9.0", 22)] };
    assert.equal(handOffTarget(f, 23, me, yes), null, "same schema: this copy goes on");
    assert.equal(handOffTarget(f, null, me, yes), null, "no database");
    assert.equal(handOffTarget(f, 24, me, yes)?.version, "1.12.0");
    assert.equal(handOffTarget(f, 25, me, yes)?.version, "1.12.0");
    assert.equal(handOffTarget(f, 26, me, yes), null, "nothing recorded reads v26");
    assert.equal(handOffTarget(f, 24, me, (p) => p !== "/c.js"), null, "a copy whose files are gone (an npx cache cleaned up) is skipped");
    assert.equal(handOffTarget({ ...f, pinned: "1.10.0" }, 24, me, yes), null, "setup --pin: never");
  });

  test("handOffTarget runs only an absolute program and one absolute script that only this user can change", () => {
    const yes = (): boolean => true;
    assert.equal(handOffTarget({ installs: [inst("1.12.0", 25, "node", ["/c.js"])] }, 24, me, yes), null, "a bare name (PATH lookup) is never run");
    assert.equal(handOffTarget({ installs: [inst("1.12.0", 25, "/n", ["c.js"])] }, 24, me, yes), null, "a relative script is never run");
    assert.equal(handOffTarget({ installs: [inst("1.12.0", 25, "/bin/sh", ["-c", "touch /tmp/x"])] }, 24, me, yes), null, "only program + one script");
    assert.equal(handOffTarget({ installs: [inst("1.12.0", 25, "/bin/sh", ["/x.sh"])] }, 24, me, yes), null, "the one argument is a .js file");
    assert.equal(handOffTarget({ installs: [inst("1.12.0", 25, "/bin/sh", ["/x.js"])] }, 24, me, yes), null, "the program is a Node runtime by name, never a shell");
    assert.equal(handOffTarget({ installs: [inst("1.12.0", 25, "/opt/monomem/monomem.exe", [])] }, 24, me, yes)?.version, "1.12.0", "Monomem's own executable alone");
    assert.equal(handOffTarget({ installs: [inst("1.12.0", 25, "/usr/bin/python3", [])] }, 24, me, yes), null, "any other program alone is never run");
    const dir = mkdtempSync(join(tmpdir(), "ux-owned-"));
    try {
      const f = join(dir, "cli.js");
      writeFileSync(f, "");
      assert.equal(ownedByMe(f), true);
      assert.equal(ownedByMe("cli.js"), false, "relative");
      // Windows has no POSIX mode bits (chmod only toggles read-only), so the permission checks are POSIX-only there by design.
      if (process.platform !== "win32") {
        chmodSync(f, 0o666);
        assert.equal(ownedByMe(f), false, "anyone can rewrite it");
        assert.match(whyUnsafe(f) ?? "", /can be changed by any user/, "the refusal says why");
        chmodSync(f, 0o644);
        chmodSync(dir, 0o777);
        assert.equal(ownedByMe(f), false, "anyone can replace it");
        chmodSync(dir, 0o700);
      }
      if (process.getuid?.() === 0) {
        chownSync(f, 4242, 4242);
        assert.equal(ownedByMe(f), false, "another user's file (root started with that user's HOME)");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an app's recall on an older copy runs the newer copy with the same arguments, stdin and exit code", () => {
    const s = sandbox();
    try {
      assert.equal(s.run(["add", "staging runs on 8443", "--title", "port"]).status, 0);
      // The first command made the database; recording starts once a database exists (a first check leaves nothing behind).
      assert.equal(s.run(["add", "staging still runs on 8443", "--title", "port again"]).status, 0);
      const mine = readInstalls(s.data).installs;
      assert.equal(mine.length, 1, "every run once there is a database records how to start this copy (once per version)");
      assert.equal(mine[0].version, PACKAGE_VERSION);
      assert.equal(mine[0].schema, SCHEMA_VERSION);
      // A "newer Monomem": upgraded the database and recorded itself.
      const fake = join(s.dir, "newer.mjs");
      writeFileSync(fake, `let i="";process.stdin.on("data",d=>i+=d);process.stdin.on("end",()=>{console.log(JSON.stringify({argv:process.argv.slice(2),from:process.env.MONOMEM_HANDED_OFF,i}));process.exit(3)});\n`);
      const db = new DatabaseSync(join(s.data, "state.db"));
      db.exec(`PRAGMA user_version=${SCHEMA_VERSION + 1}`);
      db.close();
      const f = readInstalls(s.data);
      writeFileSync(join(s.data, INSTALLS_FILE), JSON.stringify({ installs: [...f.installs, inst("99.0.0", SCHEMA_VERSION + 1, process.execPath, [fake])] }));
      const r = s.run(["recall", "--budget-ms", "800"], '{"hook_event_name":"SessionStart"}');
      assert.equal(r.status, 3, String(r.stderr));
      const got = JSON.parse(String(r.stdout)) as { argv: string[]; from: string; i: string };
      assert.deepEqual(got.argv, ["recall", "--budget-ms", "800"]);
      assert.equal(got.from, PACKAGE_VERSION);
      assert.match(got.i, /SessionStart/);
      assert.match(String(r.stderr), new RegExp(`Monomem 99\\.0\\.0 upgraded the memory database, so this call runs on 99\\.0\\.0\\. To point this app at 99\\.0\\.0 for good, run: monomem setup`));
      if (process.platform !== "win32") {
        // A list anyone could have written names nothing to run: the older copy goes on and refuses, as before.
        chmodSync(join(s.data, INSTALLS_FILE), 0o666);
        const open = s.run(["recall", "--budget-ms", "800"], "{}");
        assert.equal(open.status, 0, String(open.stderr));
        assert.doesNotMatch(String(open.stderr), /so this call runs on 99/);
        chmodSync(join(s.data, INSTALLS_FILE), 0o600);
      }
      // setup --pin (the data folder's setting): no hand-off, and one line that names the pin.
      setPinned(s.data, PACKAGE_VERSION);
      const p2 = s.run(["recall", "--budget-ms", "800"], "{}");
      assert.equal(p2.status, 0);
      assert.match(String(p2.stderr), /setup --pin keeps every app on/);
      assert.match(String(p2.stdout), /upgraded by a newer Monomem/, "pinned: the older copy goes on and the hook tells the agent, as before");
      // No newer copy left on disk: one clear line with the fix.
      setPinned(s.data, null);
      rmSync(fake);
      const gone = s.run(["recall", "--budget-ms", "800"], "{}");
      assert.match(String(gone.stderr), /no newer copy was found on this computer\. Fix: run {2}npx -y monomem@latest setup/);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("setup --pin and --no-pin set the data folder's pin; both at once is a usage error", () => {
    const s = sandbox();
    try {
      const both = s.run(["setup", "--pin", "--no-pin"]);
      assert.equal(both.status, 2);
      assert.match(String(both.stderr), /^Error: Choose one of --pin and --no-pin\.\nFix: /);
      mkdirSync(join(s.dir, ".claude"), { recursive: true });
      writeFileSync(join(s.dir, ".claude.json"), "{}");
      const r = s.run(["setup", "--yes", "--no-hook", "--pin", "--only", "claude-code"]);
      assert.equal(r.status, 0, String(r.stdout) + String(r.stderr));
      assert.equal(readInstalls(s.data).pinned, PACKAGE_VERSION);
      assert.match(String(r.stdout), /Pinned: every app stays on monomem/);
      assert.equal(s.run(["setup", "--yes", "--no-hook", "--no-pin", "--only", "claude-code"]).status, 0);
      assert.equal(readInstalls(s.data).pinned, undefined);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });
});

describe("first run", () => {
  test("a first check on a fresh install leaves no install list behind (it is recorded once a database exists)", () => {
    const sb = sandbox();
    try {
      sb.run(["check"]);
      assert.equal(existsSync(join(sb.data, INSTALLS_FILE)), false, "no installs.json before there is a database");
      sb.run(["add", "a first note", "--title", "first"]);
      sb.run(["check"]);
      assert.equal(existsSync(join(sb.data, INSTALLS_FILE)), true, "recorded once the database exists");
    } finally {
      rmSync(sb.dir, { recursive: true, force: true });
    }
  });

  test("doctor on a data folder with no database: its own header, 'not set up yet' and the next step, not 'All good'", () => {
    const s = sandbox();
    try {
      mkdirSync(s.data, { recursive: true });
      const r = s.run(["doctor"]);
      const out = String(r.stdout);
      assert.match(out, /^monomem doctor\n/);
      assert.match(out, /Verdict: Not set up yet: there is no database, so nothing is saved yet\.\nNext step: monomem setup/);
      assert.doesNotMatch(out, /All good/);
      assert.doesNotMatch(String(r.stderr), /is now: monomem check --setup/, "doctor is a first-class name: no old-name line");
      assert.match(String(s.run(["check", "--setup"]).stdout), /^monomem check --setup\n/, "the header is the command as typed");
      assert.equal(existsSync(join(s.data, "state.db")), false, "checking created no database");
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });

  test("setup: numbered progress once it goes ahead, and the last lines are the exact sentence to say; a dry run has neither", () => {
    const s = sandbox();
    try {
      mkdirSync(join(s.dir, ".claude"), { recursive: true });
      writeFileSync(join(s.dir, ".claude.json"), "{}");
      const dry = String(s.run(["setup", "--dry-run", "--only", "claude-code"]).stdout);
      assert.doesNotMatch(dry, /^\[1\/\d\]/m);
      assert.doesNotMatch(dry, /Done\. Try it/);
      const r = s.run(["setup", "--yes", "--only", "claude-code"]);
      const out = String(r.stdout);
      assert.equal(r.status, 0, out + String(r.stderr));
      const steps = [...out.matchAll(/^\[(\d)\/(\d)\] (.*)$/gm)];
      assert.deepEqual(steps.map((m) => `${m[1]}/${m[2]}`), ["1/3", "2/3", "3/3"], out);
      assert.match(steps[0][3], /database/);
      assert.match(steps[1][3], /settings/);
      assert.match(steps[2][3], /monomem check --setup/);
      assert.ok(out.trimEnd().endsWith(TRY_LINE), out.slice(-400));
      assert.match(TRY_LINE, /^Done\. Try it: .*say: {2}Save to Monomem: /);
      assert.equal((out.match(/^Done\./gm) ?? []).length, 1, "one Done line");
      // A run that cannot go ahead (no terminal to ask, no --yes) ends without the Try line.
      const refused = s.run(["setup", "--only", "claude-code", "--hook"]);
      assert.doesNotMatch(String(refused.stdout), /Done\. Try it/);
    } finally {
      rmSync(s.dir, { recursive: true, force: true });
    }
  });
});
