# Speed round 2 (measured, Windows, Node 24)

## What changed

| Change | Measured effect |
|---|---|
| `npm run build` also writes `dist/src/mcp-stdio.bundle.js`; `monomem mcp` starts it when present | start to first `initialize` reply: 305 ms to 200 ms (median of 7, same machine, interleaved) |
| Search reuses prepared statements | about 5 % on a 50,000-note fallback search (inside run-to-run noise: 10.2 ms to 9.4 ms) |
| `conflict_links.older` index | the link lookup in every search no longer scans the whole table: 592 ms to 71 ms of profiled time over about 360 searches on a 50,000-note store with 21,000 links |

`monomem-mcp` (the second bin) and `node dist/src/mcp-stdio.js` still run the plain files. Point an app at `monomem mcp` to get the one-file start.

## Proposal, not built: a warm daemon for hooks and the first MCP call

Today every hook call and every `monomem mcp` launch is a new Node process: about 200 ms (bundle) to 305 ms (plain files) before any work, plus opening the database.

Design:
1. `monomem mcp` and `monomem hook` first try a local socket (named pipe on Windows, unix socket elsewhere) in the Monomem home folder, owner-only permissions.
2. If a daemon answers, the process forwards stdin/stdout to it and exits when the app closes. If not, it starts one detached (idle exit after 10 minutes) and meanwhile serves itself, so the first call is never slower than today.
3. The daemon keeps the Store, the FTS statement cache, the document-frequency cache and the body index warm. It must keep today's per-connection state (writer marker, namespace, MCP roots) per client, not per daemon.

Expected savings (estimates from the measured pieces, not measured end to end): warm forward costs one small Node start (about 40-60 ms for a tiny launcher) instead of 200-305 ms; the first search skips body-index warm-up. Risks: a second long-lived process to supervise, stale-socket cleanup, and the security model (the socket must not widen who can write; the per-client writer stamp must come from the launcher, not from the request). Do not build until the one-file start is released and hook latency is still a complaint.
