#!/usr/bin/env node
// The `monomem-mcp` bin and `npm run mcp:stdio`: start the one-file build (mcp-stdio.bundle.js, scripts/bundle-mcp.mjs) when it
// exists, like `monomem mcp` does; the plain files are the fallback.
import { existsSync } from "node:fs";

await import(existsSync(new URL("./mcp-stdio.bundle.js", import.meta.url)) ? "./mcp-stdio.bundle.js" : "./mcp-stdio.js");
