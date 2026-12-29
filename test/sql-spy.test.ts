// test/sql-spy.ts is how the sealing tests show a word never reached SQLite. It must see what it says it sees, and it must not
// change what the code under test does: a SQL function registered while it runs keeps its number of arguments (node:sqlite
// takes it from fn.length; the 1.14.0 review found a wrapper of length 0, so a function with arguments stopped working).
import "./setup-env.js"; // throwaway MONOMEM_HOME before src loads, so a file run alone never touches the real data folder
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spySql } from "./sql-spy.js";

const W = "plumbaxquintel";

test("under the spy a SQL function that takes arguments still works, and its result is seen", () => {
  const spy = spySql([W]);
  const db = new DatabaseSync(":memory:");
  try {
    db.function("two", (a: unknown, b: unknown) => `${a}+${b}`);
    assert.equal((db.prepare("SELECT two(1, 2) AS v").get() as { v: string }).v, "1+2");
    db.function("word", (a: unknown) => `${W}:${a}`);
    db.prepare("SELECT word(1) AS v").get();
    db.aggregate("joined", { start: "", step: (acc: unknown, v: unknown) => `${acc}${v}` });
    db.exec("CREATE TABLE t(v); INSERT INTO t VALUES ('a'), ('b')");
    assert.equal((db.prepare("SELECT joined(v) AS v FROM t").get() as { v: string }).v, "ab");
  } finally {
    db.close();
    spy.stop();
  }
  assert.deepEqual(spy.hits, [`fn word: ${W}`]);
});

test("the spy sees bound values (also named ones) and SQL text, and only while it runs", () => {
  const spy = spySql([W]);
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE t(v)");
    db.prepare("INSERT INTO t VALUES (?)").run(W);
    db.prepare("INSERT INTO t VALUES (:v)").run({ v: W.toUpperCase() });
    db.exec(`INSERT INTO t VALUES ('${W}')`);
    spy.stop();
    db.prepare("INSERT INTO t VALUES (?)").run(W);
  } finally {
    db.close();
    spy.stop();
  }
  assert.deepEqual(spy.hits, [`run: ${W}`, `run: ${W}`, `exec: ${W}`]);
});
