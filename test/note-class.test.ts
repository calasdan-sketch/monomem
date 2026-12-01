// Auto-class: stable / volatile / ephemeral by plain word rules (no model). Used to word contradiction advice and as a decay hint.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyNote, decayHint, mostChangeable } from "../src/note-class.js";
import { findContradictions } from "../src/contradiction.js";
import type { NoteRecord } from "../src/store.js";

const cls = (title: string, body = "") => classifyNote({ title, body }).class;

test("ephemeral: about today, this session or a temporary state", () => {
  assert.equal(cls("Debugging the login bug today"), "ephemeral");
  assert.equal(cls("Scratch", "right now the build is red, will fix this afternoon"), "ephemeral");
  assert.equal(cls("TODO tomorrow", "ask Sam about the invoice"), "ephemeral");
  assert.equal(cls("Workaround", "temporarily using the old key for now"), "ephemeral");
});

test("volatile: versions, ports, current status, dates and deadlines that move", () => {
  assert.equal(cls("Staging port", "staging port is 8443"), "volatile");
  assert.equal(cls("Node", "we run version 22.4 on the build box"), "volatile");
  assert.equal(cls("API", "the latest release is v2.3.1"), "volatile");
  assert.equal(cls("Status", "currently waiting on the vendor"), "volatile");
  assert.equal(cls("Launch", "deadline is 2026-12-15"), "volatile");
});

test("stable: lasting rules and preferences; and no cue at all counts as stable (nothing changes for it)", () => {
  assert.equal(cls("Style", "always use tabs; never commit generated files"), "stable");
  assert.equal(cls("Decision", "we decided to keep the monorepo; the convention is one package per feature"), "stable");
  const none = classifyNote({ title: "Misc", body: "Sam likes tea" });
  assert.equal(none.class, "stable");
  assert.equal(none.reason, "no changing-fact words found");
});

test("when cues clash, the more changeable class wins (ephemeral over volatile over stable)", () => {
  assert.equal(cls("Rule", "always run tests; the port is 8443 today"), "ephemeral");
  assert.equal(cls("Rule", "never push on friday; staging port is 8443"), "volatile");
  assert.equal(mostChangeable("stable", "volatile"), "volatile");
  assert.equal(mostChangeable("ephemeral", "stable"), "ephemeral");
});

test("decay hint is plain words and never says delete", () => {
  assert.match(decayHint("ephemeral"), /couple of days/);
  assert.match(decayHint("volatile"), /30 days/);
  assert.match(decayHint("stable"), /no expiry/);
  for (const c of ["ephemeral", "volatile", "stable"] as const) assert.doesNotMatch(decayHint(c), /delete/i);
});

const note = (id: number, title: string, body: string): NoteRecord => ({ id, namespace: "default", title, body, tags: [], rev: 1, source: "", written_by: "", created_by: "", created_at: "2026-11-01T00:00:00Z", updated_at: `2026-11-0${id}T00:00:00Z` }) as unknown as NoteRecord;

test("contradiction results carry the class and advice: changing facts lean to the newer note, lasting rules ask a person", () => {
  const vol = findContradictions([note(1, "Staging", "staging port is 8443"), note(2, "Staging", "staging port is 9000")]).found[0];
  assert.equal(vol.kind, "volatile");
  assert.match(vol.advice, /newer/);
  assert.match(vol.advice, /30 days/);
  const stable = findContradictions([note(3, "Style", "the style guide uses tabs"), note(4, "Style", "the style guide uses spaces")]).found[0];
  assert.equal(stable.kind, "stable");
  assert.match(stable.advice, /person/);
});

test("rule-like notes (never / always / must not) keep 'a person should decide' even with a date cue", () => {
  const r = findContradictions([note(5, "Staging", "staging port is 8443. Never open it to the internet."), note(6, "Staging", "staging port is 9000 as of 2026-11-30. Never open it to the internet.")]).found[0];
  assert.match(r.advice, /person should decide/);
  assert.doesNotMatch(r.advice, /probably the right one/);
  const plain = findContradictions([note(7, "Staging", "staging port is 8443"), note(8, "Staging", "staging port is 9000")]).found[0];
  assert.match(plain.advice, /newer/);
});
