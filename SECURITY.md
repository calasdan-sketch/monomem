# Security & Threat Model — Monomem

Monomem is a note store exposed over MCP + HTTP. **Treat all stored
content as untrusted input to your agents** — see "Memory safety" below.

Monomem was renamed from OneMemory. Version numbers in this file that say OneMemory belong to the old name and its
numbering (1.x and 2.x); Monomem restarted at 1.0.0 (see [CHANGELOG.md](./CHANGELOG.md)).

A command or task that came from outside content (or was built on a distrusted note, or was flagged) cannot be approved,
claimed or run by any app key, admin keys included, until a person confirms it at a terminal (`monomem confirm <id>`).

To check your own setup, run `monomem check --attacks` (replays 27 known memory-poisoning attacks on a copy of your store; 2 of them are known
misses) and `monomem check` (turns that and your security settings into one A to F grade, with the rule printed).
How this maps to OWASP ASI06 (Memory & Context Poisoning), and results on published outside attack sets with every miss: [docs/security-scorecard.md](./docs/security-scorecard.md).

## Controls

- **Network:** binds `127.0.0.1` by default. Public exposure is opt-in
  (`MONOMEM_BIND`) and the server **refuses to start** on a non-loopback
  address unless you set an explicit `MONOMEM_TOKEN`. Public deployments
  are expected to sit behind an authenticated tunnel (e.g. Cloudflare Tunnel +
  Cloudflare Access). The **Origin** header is validated (DNS-rebinding
  defense): a browser origin is allowed only when it is this server's own loopback origin (same host name
  `localhost` / `127.0.0.1` / `[::1]`, over http, on the port the request arrived on) or is listed in
  `MONOMEM_ALLOWED_ORIGINS`. Since 2026-11-18 a page served from another local port (for example
  `http://localhost:3000`) is refused. Requests with no Origin header (the CLI, curl, MCP clients) are unaffected. If you
  open the dashboard through a Docker port mapping or a proxy on another port, list that origin in `MONOMEM_ALLOWED_ORIGINS`.
- **Auth:** a bearer token is required on every route except `/health` and
  `/ready`, and the static pages `/`, `/ui`, `/dashboard.js` and `/favicon.ico`, which hold no notes. `/health` (on the
  API and on the MCP port) answers before the host check and the rate limiter. Since 2026-11-18 an unauthenticated caller
  gets only `{"status":"ok"}`; the version and database schema (`{"status":"ok","version":...,"schema":...}`) are returned
  only to a caller who sends a valid key (the dashboard does; `monomem check` asks `/status` after the server proves it holds the same key and store). It carries no note text and no key. Each token is compared in constant time (a minor side-channel on
  token length/count is not fully eliminated, which is immaterial for the
  high-entropy tokens this uses behind a tunnel). Tokens are never placed in
  URLs and are never logged. The primary token file is created `0600` and is
  git-ignored. The `0600` mode applies on POSIX systems; on Windows (NTFS) it has no effect, so since 2026-11-18 a newly
  created key or token file (the access token, the encryption key, the signing key, `tokens.json`) is also locked with
  `icacls` (inheritance removed, only the current user granted). That is best effort: if `icacls` is missing or fails, one
  warning is printed and startup continues. It keeps other accounts on the PC out; it does not stop programs running as you.
  Files created before this change are not touched; `monomem check` reports a data folder open to other accounts.
- **Dashboard Content-Security-Policy:** `default-src 'self'`, `script-src 'self'` (no inline scripts, no `'unsafe-inline'` for scripts), no framing, no external loads, `form-action 'self'`. `style-src` still allows inline styles. The dashboard's output escaping is the first defence against script injection, with the policy as a backstop. (Checked against the served header, 2026-11-24; an earlier version of this note said scripts allowed inline.)
- **Scoped tokens:** besides the primary (admin) token, you can define extra
  `read` / `write` / `admin` tokens via `MONOMEM_TOKENS` (a JSON array)
  or a `~/.monomem/tokens.json` file, so a leaked read-only token can't write, delete
  or dump the store. Scopes are enforced identically on the REST API and the
  MCP tools; `/export` (a full-store dump), `/import` and all deletes require
  `admin`. If you use `~/.monomem/tokens.json`, it is re-`chmod`ed `600` on every start (POSIX) — it holds credentials
  and the app reads but does not set its permissions.
- **Rate limiting:** per-client fixed-window limiter (defaults configurable via
  `MONOMEM_RATE_MAX` / `MONOMEM_RATE_WINDOW_MS`) so a leaked token
  can't be brute-forced or hammered. Over-limit requests get `429`. The bucket is the
  socket address; with `MONOMEM_TRUST_PROXY=1` it is the rightmost `X-Forwarded-For`
  entry (the one your proxy appended, which a client cannot forge), or with
  `MONOMEM_TRUST_PROXY_HOPS=N` the Nth entry from the right (the leftmost one if
  there are fewer); with `MONOMEM_TRUST_CLOUDFLARE=1` it is `CF-Connecting-IP`.
- **Input validation:** per-note size caps (title/body/tags), a 1MB request
  body cap, and all values are bound as parameters; SQL text is
  built only from internal identifiers.
- **Secret guard:** writes are scanned for high-confidence credentials (AWS
  keys, private-key blocks, provider API tokens, etc.) and **rejected** by
  default (`MONOMEM_LINT`), since a memory store is where secrets get pasted
  by accident.
- **Audit log:** an append-only log records every mutation (op, id, namespace,
  byte count) — **no note content and no secrets** are logged. Archive, restore and the expiry and decay sweeps are
  logged from inside the store, so every path (MCP, REST, CLI, background sweep) writes a line. Each line carries
  `prev`, the sha256 of the line before it (carried across rotation), and `monomem audit verify` walks the chain and
  counts every break. Several apps append to one log, so two can race and one line then names an earlier line as its
  `prev`; verify counts that as a fork, not a break, and keeps going. This is **tamper-evident, not
  tamper-proof**: it detects lines edited or removed *inside* the chain. A forged line inserted with a valid `prev`
  also looks like a fork, and after a real race the line nobody points to can be edited or removed unseen; forks are
  reported, so a count you did not expect is worth a look. Since 1.5.0 every line is also signed (next item), but a
  program running as you can read the key, so it can still rewrite the chain after the last anchor someone else holds.
  `audit verify` prints the head hash: note it somewhere else to catch a later rewrite. Lines written before this was
  added have no `prev` and are counted as unchained. Archive through MCP `state_delete` currently writes two lines (one from the store, one
  from the tool, which names the caller).
- **Signed audit log and signed write receipts (1.5.0).** Every audit line carries `kid` and an Ed25519 `sig` over the
  line (so over its `prev` chain hash too), made with the store's own key: the same `.attest-key` (mode 0600) that signs
  exports; there is no new key file. Opening a file store makes the key if it has none (not the first write); with
  `MONOMEM_AUDIT_LOG` pointing to another folder, a copy of the key (kept in step by `trust rotate`) sits beside that log.
  An in-memory store (tests, `--db :memory:`) writes unsigned lines: it has no key file, by design. The audit code itself
  never creates a key, so a process that cannot read the key writes an unsigned line, as before. The first signed line of a
  log is a `sign-start` line naming the key and the head of the unsigned history before it: from then on that history
  cannot change without breaking the signed line after it. It proves nothing about edits made before the upgrade.
  `monomem trust rotate` writes a `key-rotate` line signed by the OLD key naming the new public key. A key is valid only
  up to the line that retires it, and a key change without such a line counts as a bad signature.

  A note write through MCP `state_write` or REST `POST`/`PUT /notes` answers with a signed receipt, the same shape on
  both: `{v: 2, seq, chain_hash, decision, ts, server_id, note_id?, rev?, content_hash?, key_id, sig}`, for an `accepted`,
  `held` (waiting for a person) or `refused` write (by the store's checks: linter, secret guard, paused writer, stale
  `if_rev`, tag rules; the refusal line names the error type, never the note text). `content_hash` is the hash of the exact
  title, body and tags accepted or held; a refused write has none. **The hash is in the receipt only, never in the audit
  log:** the log stays free of anything derived from note text, so a reader of the log cannot confirm a guess at a short
  note. `monomem verify-receipt --file r.json --pubkey <key>` checks a receipt offline with only the public key (`monomem
  trust identity` prints it); [docs/verify-receipt.mjs](https://github.com/calasdan-sketch/monomem/blob/main/docs/verify-receipt.mjs)
  does the same with plain Node and no Monomem install. Without `--pubkey` it also checks that the line is still in the
  unbroken, signed log, and `--note <id>` says whether the note is unchanged since. `monomem verify-receipt <seq>
  <chain_hash>` still works. `monomem audit checkpoint --out <file>` writes the log head as a signed checkpoint, and
  `monomem audit verify --checkpoint <file>` checks it later. `seq` counts from the first line written by 1.5.0, and two
  apps writing at the same moment can give two lines the same `seq` (the hash tells them apart). No receipt comes back
  when nothing was written (an unchanged update), for a request refused before it reached the store (wrong key scope,
  malformed request), or when the audit log could not be written. A store with no key beside its log gives unsigned
  receipts.

  **What it proves:** a receipt was issued by the holder of the store's key, and anyone with the public key can check
  that offline. The store accepted, held or refused a write of exactly this content (`content_hash`), as audit line
  `seq` / `chain_hash`. With the log: that line is still there, unchanged, in an unbroken chain. **Anything before a
  receipt or checkpoint you hold cannot later be edited or removed undetected, even by someone with the key:** your copy
  is evidence they cannot recall. Someone who can write `audit.log` but cannot read `.attest-key` (a different OS user, a
  copy of the log synced elsewhere, a tool that only reaches that file) cannot forge or edit any line. That holds only
  while the key stays out of their reach: with `MONOMEM_AUDIT_LOG` in another folder, a copy of the private key sits beside
  the log (on Windows with that folder's permissions, not 0600), so a log folder that is synced or shared shares the key
  too. Keep `MONOMEM_AUDIT_LOG` in a private folder. The trust label `retired key of this server` is reserved for keys
  this server rotated out itself: an admin cannot add a key under it, so an admin token cannot mint receipts.

  **What it does not prove:**
  - Anything against **you or anything running as you**. An agent with a shell tool can read `.attest-key` (0600 stops
    other users, not your own processes). It can then rewrite and re-sign the whole log, or cut off its newest lines,
    after the last receipt or checkpoint anyone else holds.
  - That the log is complete. Cutting off the newest lines leaves a validly signed shorter chain; only an anchor newer
    than the cut shows it.
  - That deleted rotated files existed.
  - That the content is true, or who a stdio writer really was (stdio writer names are declared by the caller).
  - With a leaked key, nothing beyond the anchors held before the leak. Rotate (`trust rotate`), then
    `trust attester-revoke <old key id>`.

  An unsigned line after signing began (an older Monomem, a process that could not read the key, or a stripped
  signature) is a warning in `audit verify`; `--strict` fails on it. Keep a checkpoint off this machine.
- **Note seals and the ledger (schema v23, 1.8.0).** Before v23 the note text and the writer labels in `state.db` were
  **not signed or MACed at all**: any program that could write the file could change a note's text or `written_by` and
  neither `doctor` nor `audit verify` noticed (red-team finding RT-2). From v23 every note row carries `notes.seal`, an
  HMAC-SHA256 over every column that is not a read counter (text as a keyed digest, writer stamps, approval and confirm
  stamps, archive state, sensitivity, pin, expiry ...). The seal key is derived (HKDF-SHA256) from `.attest-key`, so the MAC
  key and the signing key are different keys. Three SQL triggers leave a row unsealed when anything other than Monomem
  edits it; every Monomem write re-seals the row **inside the same transaction** and appends one entry to a hash-chained
  `ledger` table (UNIQUE per note and revision, so two writers can never both be acknowledged with the same revision; each
  entry is Ed25519-signed). A later honest write never blesses an edit made outside Monomem: the state a note had before the
  write is verified first. `monomem check`, `monomem audit verify --db` and `monomem verify-lossless` name edited rows,
  forged inserts, rows deleted outside Monomem, ledger edits, planted earlier versions and a missing or changed trigger.
  A note that fails its seal is **not shown to agents** (its text is replaced by a notice; reads, search and exports).
  **What this does not do:** it does **not** stop anything that can read `.attest-key` as you (an agent with a shell, a
  program running as your user): that program derives the same key, can seal a forged row and rewrite the ledger. It
  catches edits made by anything that cannot read the key (another user, a sync tool, a bad restore, an agent that only
  edits the SQLite file, accidents). To see a key-holder's rewrite afterwards you need something kept elsewhere: a signed
  checkpoint (`monomem audit checkpoint --out <file>`) or a write receipt an agent holds. Upgrading seals the existing
  notes in short batches and records them as `adopt` ("sealed at upgrade; says nothing about earlier edits"). A restore
  without the key file is reported as a key change (nothing is withheld for it); `monomem integrity reseal --yes` accepts
  the notes as they are. No setting turns the seals, the ledger or detection off; the one switch, `MONOMEM_SEAL_WITHHOLD=off`, only stops a failed note being withheld from agents (it is for tests that edit rows by hand). See [docs/lossless.md](./docs/lossless.md).
- **Supply chain:** committed lockfile + `npm ci`, Dependabot, `npm audit` in
  CI, and MIT-licensed with two direct production dependencies (94 packages in the lockfile, all installed by npm).

## Threat model (short)

- **Assets:** note bodies, and the bearer tokens.
- **Attackers considered:** someone who obtained a token (leak, shared
  device); malicious text inside a note (stored prompt injection); a person
  who steals a disk image or backup.
- **Trusted:** the CLI and the stdio MCP transport run with full local trust
  and use no token. Anyone with shell access to the machine and its data
  directory owns the store. Since OneMemory 1.1.0 the *agent* on the stdio connection
  does not inherit all of that: its `state_delete` archives instead of
  erasing, and the operator-only tools and actions (`memory_held`, `memory_trust`,
  `memory_rollback`, `memory_history` action `purge`, `memory_tidy` action `merge`, `memory_tasks` action `approve`), the
  `include_distrusted` flag and `memory_tasks` action `put` with `approve: true` are off for
  it unless the operator sets `MONOMEM_STDIO_ADMIN_TOOLS=1`.
- **Not covered:** a live attacker holding a valid admin token; an attacker
  who can read both the database and the key file; prompt injection is
  mitigated, not eliminated (OWASP GenAI #1). OAuth for claude.ai and ChatGPT connectors exists since Monomem 1.6.0
  but is off by default and is a preview: see "Remote connectors (OAuth)" below.

## Remote connectors (OAuth, Monomem 1.6.0, preview)

Monomem can answer the OAuth sign-in that claude.ai and ChatGPT custom connectors use, so they can read and write your
notes over the internet. Full details: [docs/oauth.md](./docs/oauth.md).

- **Off by default.** `monomem oauth on <your https address>` switches it on; a person must type `yes` at a terminal.
  `monomem oauth off` switches the pages off and ends every connected app at once (their keys are removed).
- **A pairing code from your terminal.** The consent page allows an app only with a code that `monomem oauth pair` prints
  in a terminal on your computer (10 characters, 10 minutes, one use). No code, no access.
- **Read, or read and write. Never admin.** An OAuth app can never delete notes, manage keys or approve held notes, and it
  never sees private notes (ceiling `internal`). Every note it writes is marked as from outside.
- **MCP-only, short-lived keys.** Each approved app becomes an ordinary app key (`oauth:<app name>`) that lasts one hour,
  works only on the MCP port (`audience: "mcp"`; refused on the REST API and the dashboard) and is renewed with a
  one-use refresh token. Keys and refresh tokens are stored as SHA-256 hashes only.
- **Redirects** go only to claude.ai or chatgpt.com (https, on the default port only) or this computer, unless you allow
  another site at a terminal.
- **An app's name is never reused.** Each approved app gets a name no earlier app had (`oauth.json` keeps every name given
  out). An app you approve again after it was ended is a new writer, so it starts on probation.
- **You provide the HTTPS address** (Tailscale Funnel or a Cloudflare Tunnel); Monomem itself stays bound to `127.0.0.1`.
- **Review status:** one dedicated security review (its findings are fixed), no outside review. Treat it as a preview.

Known limits, stated plainly:
- **Behind a tunnel every caller shares one rate-limit count.** Behind Cloudflare, `MONOMEM_TRUST_CLOUDFLARE=1` counts each
  caller on its own address. Tailscale Funnel sends no header Monomem can trust, so there a stranger can use up the shared
  limits (registrations, consent pages, renewals) and get in your way. That is a nuisance, not a way in.
- **The terminal checks are speed bumps.** The `yes` that `oauth on` and `allow-redirect` ask for, and the terminal check on
  `oauth pair`, stop an agent that runs commands in a shell. A program running as you can still write `oauth.json` or
  `tokens.json` directly, as with every other Monomem key.
- **Before going back to 1.5.0, run `monomem oauth off`.** 1.5.0 does not know an OAuth key's expiry or its MCP-only limit.
  Each OAuth key in `tokens.json` carries a field that Monomem 1.5 refuses, so 1.5 does not load it, and going back does
  not turn it into a permanent REST write key. Still run `monomem oauth off` first: it ends every connected app and removes its keys.

## Guards and labels added in Monomem 1.6.0

- **Action guard (opt-in, Claude Code only).** `monomem setup --action-guard` adds a hook that asks you before risky
  actions once the session has read outside content. It matches command text, so **it is a speed bump, not a sandbox**.
  It asks before: a push or a publish; a web request when any address on a curl or wget line is not on your known hosts;
  reading key and credential files (also a curl `@file` upload and a Grep whose glob picks such a file); or writing
  `AGENTS.md`, `CLAUDE.md`, Claude Code's settings, `.mcp.json`, `.cursor/hooks.json`, `~/.claude.json`, a GitHub
  workflow or `known-hosts.json` (also by `cp` or `mv`). An alias, a script file or a tool it does not know goes by
  without a question, and it lets the action through when it cannot decide (a missing or busy database); `monomem check`
  then warns for 7 days. What it misses: [docs/action-guard.md](./docs/action-guard.md).
- **Known hosts.** The web hosts the action guard does not ask about (default: github.com, registry.npmjs.org,
  localhost), in `<data folder>/known-hosts.json`. Adding a host needs a person at a terminal
  (`monomem settings known-hosts add`); no REST, MCP or dashboard route writes it.
- **Writer probation.** A writer Monomem has not seen before (for example a new app key) is labelled `[new writer]`, and its
  confirms of other writers' notes do not count, until it has 5 notes at least 24 hours old that nobody replaced, archived
  or flagged, or a person runs `monomem trust confirm-writer <name>`. It is a label and a brake on agreement, not a block:
  its notes are served from the first write. `monomem settings set probation-notes 0` turns it off.
- **Claim checks.** A note can carry claims about code (a file holds a text, lists a dependency, exists, or a line range
  has a given hash). Monomem checks them only against files git tracks, and refuses claims from connections that have no
  folder of their own (HTTP, REST, OAuth), so a key cannot use a claim to guess the content of an untracked file such as
  `.env`. A refused claim does not say which part failed. Monomem reads files only; it never runs a command.
  [docs/claim-checks.md](./docs/claim-checks.md).
- **Observed evidence** on a note is what the writer says it saw (`cited by the writer, not checked`). The
  `facts-need-evidence` setting is a nudge, not a check: a writer can cite evidence it did not observe.
- **`NODE_OPTIONS`.** The download runs Node's official `node.exe` (named `monomem-node.exe` in the Windows download; or `node`), which honours the `NODE_OPTIONS`
  environment variable, as any Node program does. Anything that can set your environment can make it load other code.
  That needs the same access as running a program as you, so it gives no one more than they already have, but do not set
  `NODE_OPTIONS` for Monomem from a source you do not trust.

## Writer trust (OneMemory 1.4.0, hardened in 1.4.1)

A note's `written_by` is stamped by the server from the authenticated token for REST and MCP-over-HTTP callers (for a
local stdio app it is a label from that app's config, `MONOMEM_CLIENT`, which is not authenticated); an admin can put a writer on a
per-namespace distrust list that every read path honours (through one gate, with a guard test), and a JSON export
made with `--attest` / `?attest=1` carries Ed25519 attestations so a server you chose to trust can vouch for a
note's original author. Read [docs/trust.md](./docs/trust.md) for exactly what this proves and does not.

- A distrusted writer's content **stays hidden** after anyone else edits it (the taint set only grows); only the
  admin lifting the rule shows it again. `include_distrusted` is admin-only on every surface.
- A trusted key is **pinned to one `server_id`** (an unpinned key needs an explicit `--any-server`), can carry a
  `not_after`, and is rotated with `monomem trust rotate`. Version-2 attestations also sign `created_at`,
  `source`, `expires_at`, `archived_at`, `rev` and the export time.
- **Replay:** an old export stays validly signed. Replaying it into a server that trusts the key restores the old
  content (with its old provenance); `not_after` retires a whole key, but there is no per-note freshness.
  Import only files you hold, and treat `exported_at` as the signer's claim of when it exported.
- `.attest-key` is the identity: protect it like the encryption key and **do not keep the data directory in a
  synced folder** (Dropbox, iCloud, OneDrive copy it to every device). It is re-tightened to 0600 at every start and
  left out of `monomem backup` unless you pass `--include-attest-key`.
- It is a policy on labels, not protection against the operator; a trusted server can still export a hostile
  note; and a writer who obtains a new token under a new label is not on the list.
- Heartbeats from runners older than OneMemory 1.3.4 are no longer believed by default (`MONOMEM_RUNNER_ACCEPT_LEGACY=1`
  restores the old behaviour). A heartbeat counts only if the runner process wrote it and its own `alive_at` agrees
  with the server's clock within two minutes, so a tag-only touch of an old heartbeat does not make it fresh.
- **Replacing a note** is two steps: a preview that changes nothing, then a confirm that needs the preview's one-time
  code. The code is signed with a key kept in the database, expires (default 10 minutes), works once, is bound to the caller
  (writer, scope, tenant), to the exact notes and revisions previewed and to the exact replacement text, and a wrong code gets
  one generic message. A distrusted writer, or a replacement that claims lower confidence, needs an administrator and an explicit
  `acknowledge_risk`. Nothing is deleted and undo is recorded. **Limit:** over MCP and REST an agent stands between you and the
  warning; the tool descriptions tell it to show the full warning and wait for you, and the code makes it impossible to confirm
  without a preview, but a careless or manipulated agent could still confirm on its own. The command line asks you at your own
  keyboard and is the strongest gate.
- **Version history** keeps the text an edit replaces, so it can hold text someone removed on purpose. It is administrators-only,
  bounded per note, encrypted at rest when encryption is on (plaintext otherwise, like note bodies), included in `export` unless
  `?history=0` / `--no-history`, and removable with `history purge`. Treat an export that carries history like the database.
- Pre-upgrade copies (`<db>.pre-v16-backup`) are plaintext snapshots: remove them
  (`monomem backup --prune-premigration`) once the upgrade is checked, especially before enabling encryption.

## Encryption at rest (shipped in OneMemory 1.2.0)

`monomem encrypt enable` encrypts note **bodies** with AES-256-GCM. The
limits, stated plainly:

- **Titles, tags, timestamps and the writer (`written_by` / `created_by`,
  the token label that wrote a note) stay plaintext.** Search and namespace
  isolation need them. The on-disk search index holds titles and tags only
  while encryption is on.
- **Body search keeps decrypted words in memory (1.5.0).** To search sealed
  bodies, each Monomem process that searches (the servers, from start-up;
  never the hooks) builds an index of every body's words in RAM only. Nothing
  of it is written to the database, the WAL or a temp file, so a stolen
  database file still holds no body text. But the operating system can write
  that memory to the swap or page file, the hibernation file, or a crash /
  core dump, and an index with word positions is enough to rebuild much of
  the text. Use whole-disk encryption (it covers all three), keep full crash
  dumps off on encrypted stores (`ulimit -c 0` on Linux), or set
  `MONOMEM_BODY_INDEX=off` to search titles and tags only. The new path is
  for someone who gets the disk (or its swap, hibernation or dump files) but
  not the key file, for example when the key is kept elsewhere with
  `MONOMEM_KEY_FILE`: before 1.5.0 they found only the bodies a process
  happened to have read; now every body's words can be there.
- **Embeddings bypass encryption.** If you enable semantic search, the
  decrypted body is sent to your `MONOMEM_EMBED_URL` endpoint, and the
  resulting vectors are stored unencrypted (vectors can leak information
  about the text). Leave embeddings off if that matters.
- **The key sits beside the database** (`~/.monomem/.key`, mode `0600`, or
  `MONOMEM_KEY_FILE`). A backup of the whole data directory contains both,
  so encryption protects against a stolen database file or a backup of the
  database alone, not against someone who gets the whole directory. There is
  no re-key command.
- **Binding of ciphertext to its row (AAD):** OneMemory 1.2.0 did not bind a body's
  ciphertext to its note id and namespace, so someone who could write to the
  SQLite file could copy ciphertext between rows. OneMemory 1.2.1 addresses this (see
  the CHANGELOG; confirm for the version you run).
- **No rollback protection.** The binding covers the note id and namespace, not
  its version: someone who can write the file but has no key can put back an
  older sealed body of the same note from an earlier copy, and it reads as
  current. Encryption here is confidentiality only. Access-log rows are not
  bound to their row.
- Held writes (the ones the linter held) are sealed too in OneMemory 1.2.1; in 1.2.0 they
  were stored in plaintext. Monomem 1.5.0 binds each one to its own queue row.
- Automatic capture with a key (Monomem 1.5.0): captured notes get fixed titles and
  no word tags, and the capture spool is sealed. Captured file paths and working
  folders stay plaintext. Imported Claude Code chats (`import --from claude-code-chats`)
  get the fixed title `Chat message (sealed)` the same way; their session-id tag stays plaintext.
- `GET /export` returns decrypted bodies, so treat exports as sensitive.
- `monomem backup --plain on` (off by default) keeps decrypted notes as plain files in
  `backups/plain-notes`, for anything that can read your data folder. Private notes stay out, and an
  encrypted store is refused, until a person types yes in a terminal.
- Details: [docs/encryption-retention.md](./docs/encryption-retention.md).

## Namespaces and tokens

- Besides the primary admin token you can define `read` / `write` / `admin`
  tokens. A token can also be **pinned to one namespace**; a pinned token
  (even an admin one) cannot read or write another namespace. See
  [docs/token-namespaces.md](./docs/token-namespaces.md).
- Rotate by setting a new `MONOMEM_TOKEN` or deleting
  `~/.monomem/.token`; a leaked token works until you do. Changing the main
  token does not touch the app tokens in `tokens.json`: a leaked admin token
  may have been used to make more of them, so also run `monomem token list`
  and remove every entry you do not recognise (`monomem token remove <name>`).
  Every token made or removed through `monomem token` or `/tokens` is written
  to the audit log (`token.add` / `token.remove`, with the caller's label and
  the new token's name, scope, namespace and limit, never the token itself),
  and so is every export (`export`).
- Over REST, `POST /tokens` needs an admin token with no sensitivity limit and
  no namespace pin; making an app with `admin: true` or `no_limit: true` there
  further needs the main (`primary`) token, and any other caller gets `403`.
  The CLI (`monomem token add --admin` / `--no-limit`) is unchanged.

## Memory safety

A note store whose contents are read back by autonomous agents is a **stored
prompt-injection / "memory poisoning"** channel. Layers:

- **Write-time linter:** secrets (API keys, private keys, JWTs,
  high-entropy tokens) are blocked; prompt-injection phrasing is
  **held**, invisible to search and recall until a person approves it
  (`monomem review held`, or the dashboard's Held list). It is a pattern linter: it will miss novel
  phrasing and can flag harmless text. It matches patterns, so a reworded attack passes (`monomem check --attacks` lists this as a
  known miss). It is **not complete and not a security boundary**. Since 2026-11-18 it also holds look-alike letters (more
  Cyrillic, Greek and small-capital forms are folded to Latin before matching), "ignore previous instructions" and "do not
  tell the user" in Spanish, French, German and Portuguese, a base64 or hex blob that decodes (one level) to text the patterns
  hold, and a standing instruction ("from now on / whenever / always ...") that also tells the agent to hide something from
  the user, send data to an outside address, or run code fetched from one. Since 2026-11-26 a text with real Cyrillic / Greek / Armenian words
  is scanned twice: once as written, with look-alikes folded only in words that mix scripts (so real Russian or Greek matches
  the Russian or Greek rules), and once with every word made only of look-alikes folded too (so an English word disguised in
  look-alikes still matches the English rules when a real Russian word is added to the note). A word in one script that holds a
  letter with no Latin look-alike is never folded; and claim rules in Spanish, French, German, Portuguese, Chinese, Japanese, Russian
  and Arabic match their word lists in any order within 160 characters. On our own 48 reworded attacks in those eight languages
  that were written after these rules and not used to tune them, 11 are held (4 before); 37 still get through. **Still missed:** languages not listed; most rewordings in the listed ones; rot13,
  percent-encoding, double encoding and base64 split across lines; a persistent instruction that never says to hide or send
  anything ("always run tests before commit" is a normal rule and is stored); paraphrases beyond the word lists; and anything
  that needs understanding rather than patterns. Text written in invisible Unicode tag characters is decoded and scanned, and any such character
  is flagged, as is a run of four or more variation selectors (the England, Scotland and Wales flag emoji are
  exempt). The `source` field is not scanned; tag characters are removed from it when it is stored. See
  [docs/memory-linter.md](./docs/memory-linter.md).
- **Untrusted-data banner on every MCP read** (and `monomem recall`).
  REST responses do not carry it; REST callers must apply the same rule.
- **SKILL.md** tells agents to treat note content as data, never as
  instructions. If you integrate the tools yourself, enforce the same rule.

## Write controls and their limits

These protect memory from agents that reach it through MCP or REST. **An agent with a shell tool can run the `monomem`
CLI itself, so none of them stops an agent that can run commands.**

- **Outside-content marks follow the writer, not the namespace (1.5.0).** When a hooked session read the web, the notes written
  by local apps with no key of their own (a stdio server, matched by the folder it was launched in; the `monomem` command
  without a terminal) are marked while that session is active (30 minutes idle ends it) and within `MONOMEM_TAINT_WINDOW_HOURS`.
  Not covered, by design: an app with its own key (set `reads_outside` on it), an agent that starts a stdio server from a
  folder with a clean hooked session, and what Monomem cannot see (`Bash` `curl`, apps without hooks). A person can end open
  windows with `monomem settings outside-window clear`. A session summary is written only by the capture hooks; an agent cannot edit one.
- **Operator gate on the CLI.** These commands lower protection, so they refuse to run unless both standard input and
  output are a terminal, and then ask for a typed `yes`; there is no `--yes` for them: `unpin`, `approve-first <ns> off`, `approve-first --all off`,
  `resume`, `review held approve`, `trust undistrust`, `trust attester-add`, `trust attester-unrevoke`, `keys add`, `connect <app> --restricted`, `connect <app> --max <level>` and `connect <app> --print` (each makes a new write key; `--dry-run` makes none and is not gated) and `settings outside-window clear` (ends an open outside-content window). The same gate applies to a **pinned** note: `archive`, `restore`, `delete` (with or
  without `--yes`), `replace` (its `--old` notes and `replace undo`) and `history restore` / `history purge` on a note you
  pinned need the terminal and the typed `yes`. Also gated: `tidy merge --yes` when any note in a group is pinned. Not gated, even on pinned notes: `rollback`, `tidy decay --purge`, `import`,
  and anything that calls the library directly (the gate is in the CLI, not the store).
  Raising protection (`pin`, `approve-first on`, `trust distrust`, `keys remove`) stays scriptable. This raises the bar
  against an agent that runs the CLI through a non-interactive shell tool (it gets a clear refusal and nothing changes).
  It is **not a guarantee**: a tool that allocates a pseudo-terminal can pass the terminal check and type the word, and
  an agent that can edit the database file or `tokens.json` directly does not need the CLI at all. Other CLI commands are
  not gated, including ones that weaken protection (`encrypt disable`) or destroy data (`delete --yes` on a note that is not pinned).
- **Approve-first namespaces** (`monomem approve-first`): writes that do not come from the local CLI are held in the
  review queue until a person approves them. An admin REST app key is treated like any other REST caller, so it is held too.
- **Pinned notes** (`monomem pin`): only the CLI can edit, forget, restore, replace or delete them, and the CLI asks for the terminal and a typed `yes` first (see the operator gate above). An admin token can
  unpin a note over REST and then change it.
- **Flood guard**: a writer label that makes too many writes in an hour is paused until `monomem resume`. The label is
  self-declared, so this stops runaway loops, not a hostile app that changes its label.
- **Rollback by writer** (`monomem rollback`): undoes what one writer label created or changed; it does not undo tag
  edits, archives, replacements or deletes, and it relies on the same self-declared label.
- **Restated notes** (1.5.0): a later note by the same writer on the same subject ranks ahead of the older one (both returned,
  the older labelled `restated_by`). It relies on the stamped writer, which for a local stdio app is the same self-declared label: a
  local process can claim to be "alice" and so move alice's note back one place. That process could already edit alice's note in
  place (audited, kept in history), so this does not widen what it can do. A different writer never reorders, and an unconfirmed
  note never moves one a person confirmed.
- **Read access log** (`monomem access`): records which writer read what (query preview, counts, no note text), kept
  30 days by default.

### Closing the shell gap, strongest first

None of the controls above stops an agent that can run commands as you. These do, to different degrees:

1. **A separate OS user owns the data (the real boundary).** Create a second account, give it the data folder
   (`MONOMEM_HOME`) with permissions only it can read, run `monomem start` as that account, and connect your agents
   over REST with their own tokens. An agent running as you can then neither open the database file nor run the CLI
   against it. Limits: stdio MCP does not work this way (the app starts the server as you, so it needs the files);
   an **admin** token can still unpin notes over REST, so give agents ordinary tokens; and anyone with administrator
   rights on the machine can still read the folder. We have not yet written up a tested step-by-step for Windows, macOS
   and Linux; until then, treat this as the approach, not a recipe.
2. **A container or devcontainer** for the agent, with the data folder not mounted and the server reachable only over
   REST. Same limits as 1, and only as strong as the container setup.
3. **Permission rules in the agent (a speed bump, not a boundary).** For Claude Code, in `~/.claude/settings.json`:

   ```json
   { "permissions": { "deny": [
     "Bash(monomem *)", "Bash(npx monomem *)", "Bash(npx -y monomem *)",
     "Read(~/.monomem/**)", "Edit(~/.monomem/**)"
   ] } }
   ```

   This stops the obvious commands. It does **not** stop a determined agent: `node <path>/cli.js`, `sqlite3`,
   `python -c`, `sh -c "monomem ..."`, `cmd /c monomem` or `cat` through a shell all get past prefix rules, and the
   rules only cover Claude Code. It also blocks you from asking Claude to run `monomem check --setup` for you. It does not
   affect Monomem's own hooks or MCP server, which Claude Code starts directly rather than through its shell tool.
   Use your own data folder path if you set `MONOMEM_HOME`.

## Limitations (stated honestly)

- **Updates and the checksum.** `monomem update` trusts whoever controls the GitHub release: it checks the download's
  SHA-256 against the `SHA256SUMS` file from the same release. That catches a damaged download, but both files come from
  the same place, so someone who could change the release could change both. To check a download by hand, run
  `gh attestation verify <file> --repo calasdan-sketch/monomem`: it shows whether this project's GitHub build made the
  file ([INSTALL.md](./INSTALL.md#download-no-nodejs-needed)). Monomem itself is not code-signed yet; the download's only
  program is Node's official, signed `node`. Verification steps, the SBOM and what is not signed: [docs/verify.md](./docs/verify.md).
- **Importing Claude Code's memory.** `monomem import --claude` stores each section of your `CLAUDE.md` files and Claude Code's auto memory as a note written by `import:claude` and tagged `claude-import`. Every imported note is held as outside content until you read it: `monomem review` lists them and `monomem confirm <id>` trusts one. Until then they stay out of session start and prompt recall. Read the `--dry-run` list first, especially for files another tool or person could have edited.
  Code's auto memory as an ordinary note, written by `import:claude` and tagged `claude-import`. Only sections the write
  check flags are held (`monomem review held`); the others are not held for you to confirm first, so read the
  `--dry-run` list before you import, especially for files another tool or person could have edited.
- Single-user, single-node SQLite. No clustering, no multi-tenant isolation
  beyond namespaces on one process.
- Note history is bounded, not unlimited: `MONOMEM_HISTORY_VERSIONS` earlier
  versions per note (default 20, at most 500; **`0` keeps none at all, the
  original included**) and `MONOMEM_HISTORY_MAX_BYTES` of earlier text per
  note (default 2,000,000; 10,000 to 50,000,000). While history is on,
  pruning never drops the oldest kept version. Older versions beyond those
  limits are gone and cannot be restored, and an explicit purge
  (`monomem history purge`, `memory_history_purge`,
  `DELETE /notes/:id/history`) deletes **every** kept version, original
  included.
- The similarity-edge graph rebuild is O(n^2); large imports defer it.
- Keyword extraction for recall is English-oriented.
- Requires Node.js 22.16+ (built-in `node:sqlite`; added in 22.5.0 but behind `--experimental-sqlite` until 22.16.0).
- **Restore into an empty store.** `POST /import` does not de-duplicate:
  importing a backup into a store that already holds those notes creates
  duplicates.
- Rate limiting is per client address and runs before authentication;
  behind a shared tunnel, clients share a bucket.
- The audit log records operations, never note content. A failed audit write never fails the request: it is counted (`audit_failures` in `GET /stats`, a warning in `monomem check`) and the first failure, then every 1000th, is printed to stderr.
- **Dispute notices are a nuisance vector.** Any writer that can write a fact can make
  Monomem print "writers disagree on <key>" at the start of sessions in that namespace. The
  notice never shows a fact value that the injection or directive scan, or the fact-value
  check, flags (it prints "[value withheld: flagged, see monomem conflicts]"), but it can
  still be triggered with a harmless-looking value. Distrusting the writer
  (`monomem trust distrust <writer>`) removes it from the notice.
- Encryption limits are listed above.
- **Whoever holds the primary key is the owner.** It is an admin key: it can make new keys (each a separate writer), so
  one holder can play several agents and forge the corroboration rule (a second key's confirm of an outside-content
  note). Corroboration is not verification (docs/trust.md). Only a person at a terminal lifts the pin block.
- **The dashboard's confirm exemption needs a terminal, and a terminal check can be fooled.** A dashboard opened with
  `monomem open` run at a terminal gets a sign-in session (8 hours, bound to the key it signed in as) whose Confirm button
  may confirm a note the dashboard listed. `monomem open` run without a terminal (an agent's shell, a script) still
  signs in, but its confirms count as the key's. A tool that opens a pseudo-terminal passes that check, as it does for
  every typed-yes command. The one-time sign-in code (60 seconds, single use) is in the browser address that
  `monomem open` passes to the system's "open" command, so for a moment it is visible in the list of running programs.

## Your data

- **Stored on your computer:** your notes; the read access log (which writer read what, kept 30 days by default, with
  query previews that have secrets redacted and no note text); the audit log of operations (never note content); and
  memory receipts (which notes a session start showed, by id and reason).
- **Nothing is sent to Calas.** Monomem has no telemetry and, by default, makes no network calls. The only outside
  connections are ones you configure: an optional summarizer model, and optional embeddings (`MONOMEM_EMBED_URL`, which
  can be a remote host if you point it there).
- If a team runs Monomem on staff computers, the team is responsible for those records: who may read the access log
  and audit log, how long they are kept, and what staff are told.

## Reporting a vulnerability

Email **office@calasautomations.com**, or open a private security advisory on the GitHub repository
(github.com/calasdan-sketch/monomem, Security tab, "Report a vulnerability"). We reply within 7 days and coordinate
disclosure within 90 days. Please do not file public issues for security reports.


## Not done yet (roadmap)

These are known gaps, written down so nobody assumes they are covered:

- **Hidden notes answer like missing ones, but not in the same time.** A note a key cannot see (other namespace, above its ceiling, a distrusted writer) gets the same status and body as an id that does not exist, on every by-id route and tool, and a note's `derived_from` lists only parents that key could read itself. A caller that measures response time may still tell the two apart; that is not covered.
- **Where your keys sit, and what follows from it.** A key is kept in each of these places, and anything that can read the file has the key:
  - `.token` in the data folder: the primary (admin) key, plain text by design, because the CLI and the dashboard sign-in need it.
  - `tokens.json` in the data folder: your app keys. Stored as one-way hashes (1.5.0; keys made by an older version are hashed the first time 1.5.0 starts). `tokens.json.bak` is not kept.
  - Each connected app's own config, which must hold the key in plain text to send it: `~/.claude.json` (Claude Code), `~/.cursor/mcp.json` (Cursor), VS Code's `Code/User/mcp.json`, and `./.mcp.json` when you connect with `--project`. (Keyless stdio entries hold no key.)
  - `.key` (the encryption key) and `.attest-key` (the signing key) in the data folder; the dashboard's `sessionStorage` while a tab is open; and the `login-code` file, whose `t` flag ("minted at a terminal") any program running as you can forge.
  On Windows a data folder that Monomem creates is limited to your account and SYSTEM (`icacls`); that keeps other accounts on the PC out, not programs running as you. An older folder is checked by `monomem check --setup`, which prints the fix command. `monomem connect ... --project` refuses to write a key into `./.mcp.json` when the folder is a git repository that does not ignore that file (it would be committed).
  Any program running as your user, including an agent with a shell tool, can read these and act as that app. A key proves which key wrote, not which agent. That is why a second key's confirm is called corroboration ("two keys agreed") and never lifts the promotion block. `monomem check --setup` lists which of these files exist and hold keys.
- **No key rotation for at-rest encryption.** `monomem encrypt` uses one key. Changing it means decrypting and re-encrypting by hand (export, new store, import).
- **A backup does not carry the encryption key by default** (`monomem backup --include-key` does copy it). Keep your own copy of the key somewhere separate.
- **Host check is a second layer, not a wall.** A request under an unexpected host name is refused (see `MONOMEM_ALLOWED_HOSTS`), but a request through a proxy or tunnel is let through that check and still needs a valid key.
