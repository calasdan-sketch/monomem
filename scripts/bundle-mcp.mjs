// After tsc: write dist/src/mcp-stdio.bundle.js, the stdio MCP server and its dependencies in ONE file.
// `monomem mcp` starts it when present: ~60 module files (SDK, zod, ajv) become one read, about 40 % faster to the first reply
// (measured, docs/speed-round-2.md). The tsc files stay (fallback, tests, the --js files layout). Skipped, not failed, without esbuild.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let esbuild;
try {
  esbuild = await import("esbuild");
} catch {
  console.warn("bundle-mcp: esbuild not installed, skipping dist/src/mcp-stdio.bundle.js (monomem mcp falls back to the plain files)");
  process.exit(0);
}
await esbuild.build({
  entryPoints: [join(root, "dist", "src", "mcp-stdio.js")],
  outfile: join(root, "dist", "src", "mcp-stdio.bundle.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "warning",
  legalComments: "none",
  external: ["@huggingface/transformers"], // optional local-embeddings model, imported at run time if installed
  banner: { js: "import { createRequire as __mmCreateRequire } from 'node:module'; const require = __mmCreateRequire(import.meta.url);" },
});
