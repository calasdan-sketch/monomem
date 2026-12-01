# What leaves your machine?

Run `monomem leaves`. It takes a few seconds and prints a plain result.

## What it does

1. It makes a temporary, empty store. Your own notes are not read and not changed. Your `MONOMEM_*` settings are passed on, so a remote setting you added would show up.
2. It starts a watcher inside each process it checks. The watcher records, and blocks, every attempt to reach an address outside this computer: sockets, `fetch`, and the common name-lookup and UDP calls. Some lower-level routes are not watched (see below), so a PASS is evidence, not proof. Loopback (`127.0.0.1`, `localhost`, `::1`) and local pipes are allowed. An address on your home network counts as outside.
3. It first makes two deliberate test connections (fetch and a socket) and checks the watcher caught both. If it did not, the result is "COULD NOT CHECK", not a pass.
4. It runs the MCP server (save, search, list, catch-up, whoami) and these commands: `add`, `search`, `ls`, `recall`, `who`, `check`, `export --format json`.
5. It prints one line per path, then PASS, FAIL (with each attempt) or INCOMPLETE. The exit code is 0 only for PASS.

## What it does not cover

- Commands you run on purpose that use the network: `update`, importing from a web address, a remote embeddings or sync setting you add.
- A program that Monomem starts (it is a separate process, and the watcher is only inside Node processes it starts).
- What an agent app does with the text Monomem hands it. Your assistant may send that text to its own service.
- Network routes that bypass Node's own `net`, `fetch`, `dns` (including `dns.Resolver` and `dns.promises.Resolver`) and `dgram` (send and connect) calls, such as native add-ons. Only the exact name `localhost` counts as this computer; `x.localhost` is treated as outside.
- The two test connections (a `fetch` and a raw socket to `192.0.2.1`) prove those two watchers work; the DNS and UDP watchers are covered by the test suite, not by the canary.
- Anything on a Mac or Linux machine: this was run on Windows only.

The check is also a test (`test/leaves.test.ts`), so a change that makes Monomem reach out by default fails the suite.
