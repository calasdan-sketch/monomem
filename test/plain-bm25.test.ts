import assert from "node:assert/strict";
import { test } from "node:test";
import { plainBm25 } from "../src/bench/plain-bm25.js";

test("ranks the document with the rarer matching term first", () => {
  const docs = ["the cat sat on the mat", "the dog chased a zebra", "the the the the"];
  assert.deepEqual(plainBm25(docs, "zebra"), [1]);
  assert.equal(plainBm25(docs, "the zebra")[0], 1);
});

test("returns nothing when no query term occurs, and ignores case and punctuation", () => {
  assert.deepEqual(plainBm25(["alpha beta"], "gamma"), []);
  assert.deepEqual(plainBm25(["Alpha, Beta!"], "alpha"), [0]);
  assert.deepEqual(plainBm25([], "x"), []);
});
