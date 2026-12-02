# Warm daemon (opt-in, prototype)

Off by default. Turn it on per app with `monomem mcp --warm`, `monomem-mcp --warm` or `MONOMEM_WARM=1`.

## What it does

The first launch serves itself exactly as without `--warm` and starts one background process (the daemon). Later launches are a
small forwarder: they connect to the daemon and pass the app's stdin/stdout through. The daemon keeps the database open and its
caches warm and exits after 10 minutes with no connection (`MONOMEM_WARM_IDLE_MS` changes that).

Measured on one Windows machine, Node 24, 300 notes, median of 20 launches each, time from process start:

| Start | first `initialize` reply | first `memory_search` reply |
|---|---|---|
| plain files (`mcp-stdio.js`) | 261 ms | 300 ms |
| one-file bundle (`monomem-mcp`, `monomem mcp`) | 126 ms | 165 ms |
| warm daemon (forwarder) | 42 ms | 51 ms |

## What it protects, and what it does not

- Loopback only: the daemon listens on 127.0.0.1 with a random port. It makes no other network connection (`monomem leaves` now checks the warm path too).
- Token: 256 random bits in `warm.json` in the data folder, written with mode 0600. A connection must send it first; a wrong token gets no answer. On Windows the mode bit has no effect: the file is protected only by the folder's permissions (your user profile). Any program running as you can read it, as it can already read your database. It is a same-user door, not a login.
- Per connection, not per daemon: each forwarded connection has its own writer marker (`stdio:<app>` from its own handshake), chat label, folder, namespace, set of unconfirmed notes it has read and `MONOMEM_STDIO_MAX_SENSITIVITY`. The launcher sends its folder, `MONOMEM_CLIENT` and cap; like today they are claims by the launching program, not logins.
- Settings that are decided once per process (tool list, confirm mode, database and audit paths, key files, timezone, and the version) must match between launcher and daemon. A launcher that differs is refused and serves itself, so a setting is never silently ignored. After an upgrade the old daemon is refused the same way and ends at its idle exit.
- Not covered: a second long-lived process to supervise; two launchers starting at the same moment can start two daemons (the second one exits when it sees the first); a crash of the daemon drops every connected app at once (each app then reconnects, and the next launch starts a new one).
