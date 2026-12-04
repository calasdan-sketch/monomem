// CodeQL hardening (1.10.x): a comment marker nested inside another cannot rebuild itself after one cleaning pass.
import "./setup-env.js";
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { ruleLine } from "../src/project-rules.js";
import type { NoteRecord } from "../src/store.js";

describe("CodeQL hardening", () => {
  test("ruleLine leaves no comment marker, even when markers are nested", () => {
    const n = { id: 12, title: "rule <!<!---->-- one", body: "x <!<!-- y -->--> z --<!---> end" } as unknown as NoteRecord;
    const line = ruleLine(n);
    assert.doesNotMatch(line, /<!--|--!?>/, line);
  });

  test("ruleLine also removes --!>, which browsers accept as a comment end", () => {
    const n = { id: 13, title: "rule a --!> b", body: "x <!<!-- y --!> z -<!---!>-> end" } as unknown as NoteRecord;
    const line = ruleLine(n);
    assert.doesNotMatch(line, /<!--|--!?>/, line);
  });
});
