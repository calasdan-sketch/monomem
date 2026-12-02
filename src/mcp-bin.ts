#!/usr/bin/env node
// The `monomem-mcp` bin and `npm run mcp:stdio`: start the one-file build (mcp-stdio.bundle.js, scripts/bundle-mcp.mjs) when it
// exists, like `monomem mcp` does; the plain files are the fallback. With MONOMEM_WARM=1 (or --warm) the opt-in warm forwarder runs instead.
import { existsSync } from "node:fs";

const here = (f: string): URL => new URL(f, import.meta.url);
if (process.env.MONOMEM_WARM === "1" || process.argv.includes("--warm")) {
  await import("./warm/client.js");
} else {
  await import(existsSync(here("./mcp-stdio.bundle.js")) ? "./mcp-stdio.bundle.js" : "./mcp-stdio.js");
}
