// Ease: setup from npx must not print Node's DEP0190 warning (args array with shell:true).
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectGlobalCli, realEnv } from "../src/setup.js";

test("detectGlobalCli on the Windows path raises no DEP0190 warning", () => {
  const seen: unknown[] = [];
  const orig = process.emitWarning;
  process.emitWarning = ((w: unknown, ...rest: unknown[]) => { seen.push([w, ...rest]); }) as typeof process.emitWarning;
  try { detectGlobalCli({ ...realEnv("1.8.0"), platform: "win32" }); } finally { process.emitWarning = orig; }
  assert.ok(!JSON.stringify(seen).includes("DEP0190"), JSON.stringify(seen));
});
