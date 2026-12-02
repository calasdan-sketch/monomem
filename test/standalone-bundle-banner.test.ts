// The standalone download bundles cli.js with esbuild. cli.js picks ./mcp-stdio.bundle.js (already a bundle with its own
// createRequire banner) when present; inlining it made `monomem --version` fail with "Identifier '__mmCreateRequire' has
// already been declared" on every platform. build-bundle.mjs must keep that file external. This test bundles like it does.
import "./setup-env.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url)))); // dist/test -> repo root
const script = readFileSync(join(ROOT, "scripts", "build-bundle.mjs"), "utf8");

test("standalone bundle: --version runs with mcp-stdio.bundle.js present (no duplicate createRequire)", async (t) => {
  if (!existsSync(join(ROOT, "dist", "src", "mcp-stdio.bundle.js"))) return t.skip("esbuild missing, no MCP bundle to collide with");
  const esbuild = await import("esbuild");
  // Same external list as scripts/build-bundle.mjs: the test fails if that script stops externalising the MCP bundle.
  const externals = [...script.matchAll(/external:\s*\[([^\]]*)\]/g)].flatMap((m) => [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  const dir = mkdtempSync(join(tmpdir(), "mm-banner-"));
  try {
    const out = join(dir, "monomem-bundle.mjs");
    await esbuild.build({
      entryPoints: [join(ROOT, "dist", "src", "cli.js")], outfile: out, bundle: true, platform: "node", format: "esm", target: "node22",
      logLevel: "error", legalComments: "none", external: externals,
      banner: { js: "import { createRequire as __mmCreateRequire } from 'node:module'; const require = __mmCreateRequire(import.meta.url);" },
      define: { __MONOMEM_VERSION__: JSON.stringify("0.0.1") },
    });
    const r = spawnSync(process.execPath, [out, "--version"], { encoding: "utf8", env: { MONOMEM_HOME: dir, MONOMEM_AUDIT_LOG: join(dir, "a.log") } });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /already been declared/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
