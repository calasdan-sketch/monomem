// Ease: the first screen of the README leads with the two commands a newcomer needs.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "../src/config.js";

test("README: the first code block, within the first 12 lines, has demo and setup", () => {
  const top = readFileSync(join(PROJECT_ROOT, "README.md"), "utf8").split("\n").slice(0, 12).join("\n");
  assert.match(top, /npx monomem demo --open/);
  assert.match(top, /npx monomem setup/);
});
