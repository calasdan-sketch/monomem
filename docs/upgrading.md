# Upgrading

## Every upgrade (read this first)

1. Global install: `npm i -g monomem@latest`.
2. Then everyone: **run `monomem setup` again.** When setup ran through `npx`, each app entry and hook names the exact version
   it was set up with (`npx -y monomem@1.5.0 ...`). Those keep launching the old copy after you upgrade. Once the new version
   has upgraded the database, an old hook cannot open it and session start comes back **empty, without an error**. Setup again
   re-points every entry and hook at this version (it shows the change and asks first; `monomem setup --undo` reverses it).
3. `monomem check --setup` (formerly `monomem doctor`): it warns `... launches monomem X, this is Y` (with "run monomem setup") while anything still names the old
   version.

Since 1.6.0 the server also makes a backup every day by itself (`<data>/backups`, see [footprint.md](./footprint.md)), and a
backup goes back with `monomem backup restore <folder>` (it was `monomem restore <folder>`, which still works for now).

**New names in 1.6.0.** Several commands and MCP tools have new names; every old one still works (old commands for good,
old MCP tool names for one release). Commands: `check` (was `health`), `check --setup` (was `doctor`), `check --attacks`
(was `drill`), `review held` (formerly `quarantine`), `activity` (was `changes`), `tidy edges` (was `rebuild-edges`),
`keys` (was `token`), `settings` (was `config`), `replace` (formerly `supersede`); `monomem help --all` lists them all.
MCP: 16 `memory_*` tools, seven shown by default; `MONOMEM_TOOLS=legacy-1.5` shows the 1.5 tool list. See
[configuration.md](./configuration.md) (`MONOMEM_TOOLS`).

**Syncing computers (`monomem sync` / `sync --git` / a shared folder)?** Since 1.6.0 a forgotten or deleted note keeps its
sync file with two extra lines (`archived_at`, `archived_by`) instead of the file being removed, and the other computer archives
its copy (never deletes it); see "Tombstones" in [file-sync.md](./file-sync.md#layout). While one computer still runs
1.5.x, that computer writes each such file back without the two lines and the newer one adds them again, so **every sync makes
one extra commit (or file write) per archived note** until both are upgraded. Nothing is lost or changed in your notes; it is
only noise in the repository history. Upgrade every computer that syncs to stop it.

**Going back to 1.5.** This release did not change the database format (it is still schema v22), so 1.5.x opens a
database 1.6 used, with no restore. 1.6 adds a few side tables, each made the first time a feature needs it
(`session_notices`, `note_reads`, `writer_probation`, `note_evidence`, `code_claims`, `note_branches`,
`rules_file_watch`, and `passages_fts` when passage pooling is on); 1.5 ignores them, and 1.5 does not show the new
labels (echoes and the other 1.6 labels). Install the older version (`npm i -g monomem@1.5`) and run
`monomem setup` again so your apps point at it. The sync note above applies while the two versions run side by side.

- **If you switched OAuth on, still run `monomem oauth off` first.** 1.5 does not know an OAuth key's one-hour expiry or
  its MCP-only limit (`expires_at`, `audience`). Each OAuth key also carries a field that 1.5 refuses, so 1.5 simply does
  not load it: a key claude.ai or ChatGPT still holds does not become a write key that never expires. `oauth off` removes
  every OAuth key, so nothing is left behind for later.
- **What 1.5 does not keep up to date while it runs**, and how 1.6 catches up when you come back:
  - Branch memory: a note edited under 1.5 keeps the branch it had in 1.6 until 1.6 writes it again. This affects ranking
    only.
  - What a note touched: no reads are recorded while 1.5 runs, so `monomem why <id> --touched` shows less for that time.
  - Probation: a new app key or unknown writer that first wrote while 1.5 ran starts probation on its first 1.6 write
    (a label, and its confirms do not count yet). Apps you connected with `monomem setup` are not put on probation.
  - Passage pooling (if on) catches up from the change log, or rebuilds its index if that log was trimmed.
  - The evidence and claims of a note deleted under 1.5 are removed with it (database triggers); an edit under 1.5 leaves the new
    version without evidence, as in 1.6.

**Claude Code permission lists.** If you allowed Monomem's 1.5 tools by name in Claude Code's permission settings
(`mcp__monomem__state_write`, `mcp__monomem__state_search` and the other `mcp__monomem__state_*` or `catch_up` names),
Claude Code will ask again for the 1.6 tools, because they have new names: `mcp__monomem__memory_save`,
`mcp__monomem__memory_search`, `mcp__monomem__memory_read`, `mcp__monomem__memory_list`, `mcp__monomem__memory_archive`,
`mcp__monomem__memory_replace` and `mcp__monomem__memory_catch_up` by default. Add those names (or `mcp__monomem` for all
of Monomem's tools) to the same list.

## Monomem 1.8.0 (database schema v22 to v23: note seals and the ledger)

- **What changes.** One column (`notes.seal`), two tables (`ledger`, `seal_dirty`), two indexes and three triggers are added; nothing existing is
  rewritten at the upgrade. A verified copy is made first, at `<database>.pre-v23-backup`, like every upgrade.
- **The notes are sealed after the upgrade, in short batches** (about a quarter of a second at open, the rest in the background of a running server
  or at the next opens), so a very large store does not wait. `monomem check` shows how far it is; `monomem integrity seal` finishes it now. Until
  it is finished a note without a seal is served as before. The seal records the notes as they are at that moment (`adopt` in the ledger); it says
  nothing about earlier edits.
- **One way only.** Older versions refuse a v23 database. To go back: stop every app that uses Monomem, `monomem restore <database>.pre-v23-backup --yes`,
  install the older version. Anything written after the upgrade is not in that copy.
- **A restore without `.attest-key`** makes a new key; the seals were made under the old one. `monomem check` says so (nothing is hidden for it).
  Put the old key file back, or accept the notes as they are: `monomem integrity reseal --yes`.

## Monomem 1.4.0 and 1.5.0 (database schema v19 to v22)

Applies to Monomem 1.3.x (and to a development build that already made the store v20 or v21). A fresh install needs none of this.

- **Close every app that uses Monomem first** (Claude Code, Claude Desktop, Cursor, Codex, the server), then upgrade and start
  them again. An app still running the old version keeps writing in the old shape after the file is upgraded; 1.3.x and 1.4.x
  cannot notice that. From 1.5.0 on, a running Monomem notices a newer upgrade and refuses to save ("restart this app") until
  you restart it. `monomem check --setup` only reports an older database; it never upgrades it.

- **What changes.** The first start migrates the database from schema v19 to **v22** (1.4.0 and 1.5.0 ship as one step): new columns on notes (when the upgrade ran,
  who approved a held write and when, the latest confirm), two on held writes (their forget date and confidence), one on capture
  sessions, and two new tables (confirms, and "derived from" links between notes), and, from 1.5.0, when a note's title or body last changed (the re-confirmation clock starts there, not at any edit) and the folder of the local process that wrote it, plus three small tables (agents' "this looks wrong" flags, the retry keys that stop a repeated write from saving a note twice, and the per-writer counts `monomem trust` shows) and two index changes. No note text is rewritten. Every note that exists
  at the upgrade is marked with the upgrade time, so nothing that showed before the upgrade is hidden after it.
- **A verified backup is made first**, at `<database>.pre-v23-backup`. The upgrade does not run if that copy cannot be made.
  Remove it when you are happy: `monomem backup --prune-premigration`. `monomem check --setup` warns once a copy is more than 14 days old.
- **Your app keys are hashed on the first start of 1.5.0 (automatic).** Each plain-text key in `tokens.json` is replaced by its
  one-way hash; the rewrite is atomic, `tokens.json.bak` (which held the plain text) is deleted, and starting again changes nothing.
  Your apps keep working: they still send the key in their own config. The main key in `.token` stays in plain text (the CLI
  and the dashboard sign-in need it). **Going back is the catch:** Monomem 1.4.x and older cannot read a hashed entry, so after
  a downgrade those apps are refused until you run `monomem connect <app>` again to make each a new key. (Restoring the
  `.pre-v23-backup` database does not bring back the old `tokens.json`.) `monomem keys harden` hashes by hand; `monomem check --setup`
  warns if a key is still in plain text.
- **One way only.** Monomem 1.3.x and older refuse a v22 database instead of opening it. If several machines share one database,
  upgrade all of them.
- **To go back to 1.3.x:** close every app that uses Monomem and stop the server, then `monomem restore <database>.pre-v23-backup --yes`
  and install the older version (`npm i -g monomem@1.3.5`). Anything written after the upgrade is not in the backup; the copy-aside keeps it.
- Afterwards run `monomem check --setup`, then `monomem check`. What is new: [CHANGELOG.md](../CHANGELOG.md).

**Day 1.** Session start, search and lists show the same notes as before. Notes that existed at the upgrade are exempt from the
outside-content hold (unless a later edit marks them). One change: an old note that carries a 1.3.5 outside-content stamp (a
session summary that read the web) can no longer be pinned or used as a replacement by an admin key or an agent; `monomem
pin` in a terminal still can, after you type yes. Also new: `monomem add` run from an agent's shell or a
script (not a terminal) is marked like any other writer's notes. What is new: notes written from now on after an agent read a web page or another MCP server's output
(when Monomem can see it) land **unconfirmed**. They are labelled, kept out of session start, and one line says how many:
`Monomem: N notes from outside content wait for confirmation (not shown). Review: monomem review`. See
[trust.md](./trust.md#outside-content-140).

**About day 31.** Re-confirmation expiry is on in **label** mode by default. Notes nobody edited or confirmed in the 30
days since the upgrade start showing `[expired - not re-confirmed in 30 days]` in search and in session-start index lines.
Nothing is hidden or deleted, and their ranking does not change. You can:

- leave it, and confirm notes as you check them: `monomem review`, then `monomem confirm <id> --source "..."` (or
  `monomem review --confirm-all` after reading the list);
- turn the label off: `monomem settings set confirm-mode off` (asks you to type yes);
- make expired notes stay out of session start: `monomem settings set confirm-mode enforce`. Changing the mode restarts
  every note's clock, so nothing expires for another 30 days.

Details: [search.md](./search.md#re-confirmation-expiry).

## Monomem 1.3.0 (database schema v18 to v19)

Applies to Monomem 1.2.x. A fresh install needs none of this.

- **What changes.** The first start migrates the database from schema v18 to **v19**: a sensitivity label on notes (every existing note
  becomes `internal`), one column on the change log and one on held writes. No note text is rewritten, and nothing becomes hidden until
  you give an app key a limit (`monomem connect <app> --max internal`). What it means: [sensitivity-labels.md](./sensitivity-labels.md).
- **A verified backup is made first**, at `<database>.pre-v19-backup` (for example `state.db.pre-v19-backup`). The upgrade does not run
  if that copy cannot be made. It still holds every note as it was, deleted ones included, so remove it when you are happy:
  `monomem backup --prune-premigration`.
- **One way only.** Monomem 1.2.x and older, and OneMemory, refuse a v19 database instead of opening it and ignoring the labels. If
  several machines share one database, upgrade all of them.
- **To go back to 1.2.x:** close Claude Code, Claude Desktop and every other app that uses Monomem, and stop the server. Then, with the
  OLD or the new build: `monomem restore <database>.pre-v19-backup --yes`. It copies your current database aside first
  (`<database>.before-restore-<time>`), removes the stale `-wal`/`-shm` files and checks the result. Then install the older version
  (`npm i -g monomem@1.2.1`) and start it. Anything written after the upgrade is not in the backup; the copy-aside keeps it.
  Without the `restore` command (an old build): put the backup in place of `state.db` by hand and delete `state.db-wal` and `state.db-shm`.
- Afterwards run `monomem check --setup`, then `monomem check`. What is new: [CHANGELOG.md](../CHANGELOG.md).

## Monomem 1.2.0 (database schema v16 to v18)

Applies to Monomem 1.1.x and OneMemory 2.x. A fresh install needs none of this.

- **What changes.** The first start migrates the database from schema v16 to **v18**: the read access log, flood-guard
  counts, pinned notes and per-writer history for rollback. No note text is rewritten. The search index is rebuilt once
  for prefix search (about half a second per 50,000 notes).
- **A verified backup is made first**, at `<database>.pre-v18-backup`. The upgrade does not run if that copy cannot be made.
- **One way only.** An older Monomem or OneMemory cannot open a v18 database. If several machines share one database, upgrade all of them.
- **To go back:** stop every Monomem process (server, MCP clients, runners, the CLI). Put `<database>.pre-v18-backup` back
  as the database and delete the `-wal` and `-shm` files beside it. Install the older version and start it. Anything written after the upgrade is not in the backup.
- Afterwards run `monomem check --setup`, then `monomem check`. What is new: [CHANGELOG.md](../CHANGELOG.md).

## Older upgrade notes (OneMemory)

> Unless a version is called Monomem, it is a **OneMemory** version (1.x and 2.x): OneMemory was this project's earlier name, and Monomem restarted at 1.0.0 ([CHANGELOG.md](../CHANGELOG.md)). Schema numbers (v14, v15, v18) belong to the database and carry on across the rename.

> **OneMemory 1.6.0 from 1.4.x or 1.5.0 (historical)?** The first start migrates the database from schema v14 to **v15** (confidence and replace columns,
> and tables for history, one-time codes and the replace log). Nothing is rewritten: no note text is touched. A verified copy is made first at
> `<database>.pre-v15-backup`, and the upgrade does not run if that copy cannot be made. To go back: stop everything, put that copy back as the
> database, install the older version. What is new: [replacing-memories.md](./replacing-memories.md). The rest of this page was written for OneMemory 1.3.x to
> 1.4.x. The copy is always named after the schema it upgrades to: `pre-v15-backup` then, `pre-v18-backup` for a current build (which is what the steps below show).

> **Moving to the release with sensitivity labels?** The first start migrates the database from schema v18 to **v19**: one new column on notes
> (`sensitivity`, every existing note becomes `internal`), one on the change log and one on held writes. No note text is touched, and nothing
> becomes hidden until you give a token a `max_sensitivity` ceiling. A verified copy is made first at `<database>.pre-v19-backup` (same rules
> as below). Older Monomem builds refuse a v19 database rather than open it and ignore the labels. What is new:
> [sensitivity-labels.md](./sensitivity-labels.md).


This page is for an existing OneMemory 1.3.x install moving to OneMemory 1.4.x (1.4.2 is the last 1.4.x; 1.5.0 only adds the benchmark and needs no migration). Nothing here is
needed for a fresh install.

**EXPERIMENTAL since OneMemory 1.4.x:** signed attestations, cross-server writer ids, `trust rotate`,
`trust attester-revoke` and the `--any-server` flag. They may change in a minor release. The local
distrust list and writer labels are the stable part. See [trust.md](./trust.md).

## What happens when you start 1.4.x (OneMemory)

1. **The schema upgrade is one-way.** The first start on a database at schema v1 to v13 migrates it to v14
   (new columns, three small tables, an index over note writers). No note text is touched. An older
   version cannot open a v14 database.
2. **A backup is made first.** Before migrating, Monomem writes a verified copy to
   `<database>.pre-v19-backup` (it is built as `.partial`, then checked: it must hold the same number of notes
   as the database, have the old schema version and pass an integrity check; only then is it renamed). If a
   valid copy from an earlier attempt exists it is kept under a dated name and a fresh one is made; a copy
   that cannot be read (permissions) is never deleted, only moved aside. **The upgrade does not run when the
   copy cannot be made** (for example the disk has no room: free about the size of the database plus its
   WAL). It stops with an error and the database is untouched. To upgrade anyway, take your own
   `monomem backup` and set `MONOMEM_SKIP_PREMIGRATION_BACKUP=1` for that start; there is then no way
   back to the older version.
3. **Expect a delay on the first start** of a large database: building the index takes a few seconds per
   hundred thousand notes. In Docker or a service manager, give the health check a start period
   (the image uses `--start-period=60s`; use a longer one for a very large database) so the container is not reported
   unhealthy (and restarted by an orchestrator) mid-migration.
4. **The data directory must be writable** (the migration, the backup copy and the signing key all write
   there). On a read-only mount Monomem stops with a readable message naming the directory (for new and existing databases alike).
5. **Stored writer labels are cleaned once.** Labels are compared after Unicode normalisation (NFKC) and with
   invisible format characters (zero-width joiner, bidi marks) removed. The first start of 1.4.2 re-writes
   the stored labels of older notes (and any distrust rule) that this changes, so a rule keeps matching them.
   It is automatic, runs once and touches only rows that change.

Run `monomem check --setup` afterwards: it lists the pre-migration copies with size and age, and warns about
leftover `.partial` files.

## Rolling back (older versions: OneMemory 1.4.x and the v19 upgrade)

> **On Monomem 1.4.0 or 1.5.0?** This section is not for you. Follow "To go back to 1.3.x" in
> [Monomem 1.4.0 and 1.5.0](#monomem-140-and-150-database-schema-v19-to-v22) (it restores `<database>.pre-v23-backup`).

To roll back an older upgrade:

Stop every Monomem process (server, MCP clients, runners, the CLI). **Move** `<database>.pre-v19-backup`
over the database (a copy would leave the original; remove the `-wal` and `-shm` files next to it),
reinstall 1.3.x and start it. Anything written after the upgrade is not in the backup. Once you are happy
with 1.4.x, `monomem backup --prune-premigration` deletes the copies (they are plaintext even if you
later enable at-rest encryption). Stale `-journal` sidecars and old partial copies are swept
automatically.

## What behaves differently

- **Old notes have no writer.** Rows from before schema v13 have `written_by` of `""`. A distrust rule
  affects what is written from now on; it cannot say who wrote the older notes.
- **Runners older than 1.3.4** write a heartbeat with no writer marker, which 1.4.x no longer believes.
  Update the runner ([RUNNER.md](https://github.com/calasdan-sketch/monomem/blob/main/docs/RUNNER.md)), or set `MONOMEM_RUNNER_ACCEPT_LEGACY=1` as a stopgap.
- **The default export keeps its shape**: `{"notes": [...]}` with no header and no signatures. The notes in
  it carry extra fields (`merged_from_writers`, `written_by`, ...). `?attest=1` / `--attest` adds the
  signed envelope; `import` accepts the plain object, the envelope and a bare array.
- **Import streams.** `monomem import --file` reads the file in batches instead of loading it whole.
  For a file with several batches the similarity edges are not rebuilt per batch: run
  `monomem tidy edges` afterwards (the command prints that hint).
- **Notes imported without a verified attestation** are marked `imported_unverified: true` and the agent
  banner says so. The default still accepts them. To refuse them, use `--require-attestation`,
  `require_attestation` over the API, or `MONOMEM_IMPORT_REQUIRE_ATTESTATION=1`.
- **`include_distrusted`** is admin-only, and for a namespace-pinned admin with read grants it applies to
  that key's own namespace only. The main app key (`MONOMEM_TOKEN`) is always an admin key.
- **New variables** (all optional, documented in [configuration.md](./configuration.md)):
  `MONOMEM_ATTEST_MIN_VERSION`, `MONOMEM_IMPORT_REQUIRE_ATTESTATION`, `MONOMEM_TRUSTED_ATTESTERS`,
  `MONOMEM_ATTEST_KEY_FILE`.

## A short checklist

1. `monomem backup --out <dir>` yourself as well; the automatic copy is only the pre-upgrade state.
2. Check free disk space (database size, plus the same again for the copy).
3. Upgrade, start, wait for the migration, run `monomem check --setup`.
4. If you use several servers: read [trust.md](./trust.md), decide whether you want attestations at all
   (they are EXPERIMENTAL), and back up the signing key (`trust export-key --out <file>`,
   `backup --include-attest-key`).
5. Update runners older than 1.3.4.

## Upgrades without re-running setup

From this version on, every Monomem copy records how to start itself in `<data folder>/installs.json`. When an app still starts an
older copy (the version written into its settings) and that copy cannot read the newer database, it hands the call to the newest
recorded copy that can, with one line on stderr saying so. If none is left, it prints one `Error: ... Fix: ...` line. Copies
released before this version cannot hand off, so after upgrading from one of them, run `monomem setup` once.
It runs a recorded copy only when it is a Node runtime (by name, at an absolute path) with one absolute `.js` script, or
Monomem's own executable alone, never a shell or another program. On macOS and Linux the script (or executable), `installs.json`
and the data folder must also be yours and not writable by others. The Node runtime itself is not held to that: a preinstalled
Node is often owned by the system, and it is the same Node you already run everything with. Otherwise the older copy refuses
the newer database as before, and its error line says which file was not safe to start.
For reproducible installs that must never switch copies, run `monomem setup --pin` (undo with `--no-pin`).
