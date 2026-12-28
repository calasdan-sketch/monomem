# Who wrote this? (provenance)

One memory that every agent reads means whatever one agent writes, the next one
trusts. Since 1.3.3 a note says which connection wrote it, and the writer cannot
fake that.

## The fields (glossary)

Seven writer-related fields exist because they answer seven different questions. The table is the
whole truth: who sets each, when it changes, and whether a distrust rule or `not_written_by` looks at it.

| Field | Question it answers | Set by | Changes when | Distrust rule / `not_written_by` |
|---|---|---|---|---|
| `written_by` | who last changed the **content** (title or body)? | the server: from the app key's label for callers with an app key; for a local stdio app, a label set in that app's config (`MONOMEM_CLIENT`, not authenticated); for a CLI or server job, a fixed marker | every content edit (not tags, status, archive); a merge | yes (current writer) |
| `created_by` | who first wrote it? | the server | never | no, on its own (kept for display and audit) |
| `writer_id` | which database minted that label? `<server_id>/<written_by>` | derived | with `written_by` | the id form of a rule uses it |
| `merged_from_writers` | whose hands has the content passed through? (the **writer set**; formerly called the taint set) | the server: merge sources, every earlier content writer, claimed names from an import | **only grows**; survives edits and exports | yes: any listed name matches |
| `attested_writer`, `attested_by` | the original author a **verified** signature vouched for, and the vouching server | an import whose attestation verified against a trusted key | cleared by a later content edit (the previous values move into the writer set) | yes |
| `imported_written_by`, `imported_created_by` | what a file or payload **claimed** (for a folder of notes: its header, its folder, its git history or `--writer`) | the import (unverified) | only by a later folder import of the same file, which may fill in or correct it (the earlier name stays in the writer set) | adds to the writer set at import time (copied into `merged_from_writers`); the field itself is display only |
| `source` | what the client says it is | the client (free text) | any edit | no (a claim) |
| `imported_unverified` | did this note arrive **without** a verified attestation? (`true` or absent) | an import whose attestation was missing or failed (OneMemory 1.4.2) | never | no (a display flag; the claimed names are in the writer set) |
| `file_refs`, `file_refs_label` | which ids did the **import file** give for itself? `receipt`, `attempt_id`, `task_id`, `run_id`, `trace_id`, `request_id`, `revision` (1.13.0) | a file import, from the file's header (unverified) | a later import of a file that has any (a file without them leaves them) | no: never used for trust or matching, and word search does not see them; an exact id can be looked up (`search --ref`) |

### Fields added in Monomem 1.4.0

These appear on a record only when they are set, so a note that has none of them keeps its exact older shape. All of them
except `derived_from` are set by the server, never by a write (a REST `PUT` that echoes them back has them ignored).

| Field | What it says | Set by | Changes when |
|---|---|---|---|
| `grandfathered_at` | the note existed before the 1.4.0 upgrade (the upgrade time). Exempts it from the outside-content hold and starts its expiry clock | the schema v20 upgrade | cleared if a later edit adds a new outside-content mark |
| `approved_at`, `approved_by` | when, and by whom, a held write was approved. `created_at` / `updated_at` keep the time the write was made | approving a held write ([memory-linter.md](./memory-linter.md#held-writes)) | the next approval of a held edit |
| `confirmed_at`, `confirmed_by`, `confirmed_kind`, `confirmed_rev` | the strongest counted confirm: when, who, `human`, `admin` or `corroborated`, and the note version it covers. It applies only while `confirmed_rev` equals the note's `rev` | a counted confirm ([trust.md](./trust.md#confirming-notes)) | a stronger or equal confirm; a weaker one is recorded in the `confirmations` table but leaves these alone |
| `unconfirmed`, `unconfirmed_label` | `true` and `[unconfirmed - from outside content]`: the note carries an `obs.origin:*` mark, is not grandfathered, and no confirm covers this version | computed on read | an edit (unconfirmed again), a counted confirm |
| `expired`, `expired_label` | `true` and `[expired - not re-confirmed in N days]`: nobody changed or confirmed it within the period ([search.md](./search.md#re-confirmation-expiry)) | computed on read; never in mode `off` | an edit, a confirm, a mode change |
| `derived_from` | ids of the notes this one says it was built from. A claim by the writer, only ever added to | the writer (`derived_from` on a write) | grows; never shrinks |
| `built_on_distrusted`, `built_on_distrusted_label` | `true` and `[built on a distrusted writer]`: a note in `derived_from` was touched by a distrusted writer (one hop) | computed on read | a distrust rule added or removed |

The outside-content mark itself is not a field: it is the reserved `obs.origin:*` tags in `tags`
([trust.md](./trust.md#outside-content-140)). A stated `source`, and the source on a confirm, stay claims: Monomem
never fetches or checks them.

**Change-feed names.** The feed (`/changes`, `memory_catch_up` action `changes`) reports the writer of the *note* next to the
actor of the *change*: `writer_id` is `<server_id>/<label>` of the entry's own writer, `note_written_by` is
the note's current `written_by` as of that entry, and `note_writer_id` is `<server_id>/<note_written_by>`.
The filters `written_by` / `not_written_by` and `note_written_by` / `not_note_written_by` read those
(the `not_` forms also look at the writer set). The change log also stores the note's attested pair and writer set at the time of the entry (`note_attested_writer`,
`note_attested_by`, `note_merged_from`) so that filtering still works after the note is deleted.

**Why these were not collapsed into one `touched_by` set (reviewed in OneMemory 1.4.1).** The writer set *is* the
single thing a policy needs, and the three matchers read nothing else in practice. But
`written_by` and the attested pair have jobs of their own that a set cannot do: `written_by` is "who
holds the content now" (the `written_by` / `note_written_by` filters, the WHO WROTE THIS banner, and
the stamp the runner trusts for heartbeats), and the attested pair is a *verified* author that a
signature covers exactly (any change to a covered field breaks it). Folding them would change the shape of every API result and the
signed record, and need a migration over every row and change-log entry. OneMemory 1.4.1 keeps the shapes
(additive changes only), makes the writer set complete (earlier writers and claims are in it), and
documents the table above. A future major version can collapse the display fields once clients stop
reading them.

### Exactly what `written_by` means

`written_by` is stamped when a note is created and whenever its **title or body** changes. It
is **not** changed by metadata-only writes: tag edits, a task being claimed, leased,
approved or having its status changed, the runner recording a command's outcome, archive and
restore, or an edit of `source`. Who made such a change is recorded in the change log
(`change_log.actor`), not in `written_by`. So an admin tagging an untrusted agent's note does not
become its author, and `not_written_by=<untrusted agent>` keeps hiding it. A merge made by
`memory_tidy` action `merge` is stamped with whoever ran the merge (its sources are deleted), and the
note stores `merged_from_writers` (the sources' distinct writers; since OneMemory 1.4.1 also every earlier content writer
of the note, so a rewrite never clears them). `not_written_by=<a source's writer>` therefore treats the merged note as touched by that writer
and hides it, and a distrust rule on that writer hides it too. The task *text* is the content: editing a task's title, next step, notes or command
changes `written_by`, and the approval is voided anyway.

`written_by` is, in order:

1. the **label of the authenticated app key** behind the call (REST, MCP over HTTP);
2. else a fixed marker for the process: `stdio` (the local MCP stdio server; `stdio:<app>` when
   its launch config sets `MONOMEM_CLIENT`, which `monomem setup` does per app. That name is
   self-declared by the config file, not authenticated), `cli` (an
   `monomem ...` command, including `import --dir` and `tidy merge`), `server` (the
   long-running server's own background jobs), `runner` (the command runner process, which writes
   the heartbeat that `memory_tasks` action `runner` trusts);
3. else `""` (unknown): a library caller with no identity, or any row written before
   schema v13.

It is read from the connection, never from the request. Sending `written_by`,
`created_by` or `imported_written_by` in a create, update or import body does nothing
(the MCP tools do not even declare them). Labels are normalised first (control characters become spaces, runs of whitespace collapse, ends
are trimmed). A token whose label is `stdio`, `cli`, `server` or `runner` (any letter case), or
starts with `token:` or `stdio:`, is stored as `token:<label>` so it cannot pass as a marker or as another
token's escaped form; an unlabeled token is stored as `(unlabeled)`. A label over 100 characters is
stored as its first 87 characters plus `~` and 12 hex digits of its SHA-256, so two long labels with
the same start stay different; the `written_by` / `not_written_by` filters apply the same rule, so
passing the full label finds it.

Give each client its own token and label (`MONOMEM_TOKENS`: `{"token", "scope", "label"}`).
Two clients sharing one token share one `written_by`; that is the limit of what the server
can know.

## Where you see it

- **Notes, lists, search hits (`memory_search` in every mode), export** carry `written_by` and `created_by`.
- **Tasks and handoffs** (`memory_tasks` actions `put` / `list` / `get`, `memory_sessions` action `handoff`, `memory_catch_up`)
  carry `written_by` (and tasks `created_by`). A task's `owner` and a handoff's `surface` are
  still the writer's own claims.
- **MCP results**: the first content block is unchanged (untrusted-data banner + JSON). A second
  block, "WHO WROTE THIS", lists one line per note, e.g.
  `- #12: written by claude-desktop (token) - claims source="cursor" (unverified)`. Capped
  at 25 lines; claims are flattened to one line so one cannot forge another line.
- **Session-start recall**: `- claude-desktop (token), claims source="cursor": [Title]: ...`
  for stamped notes, and index lines read `#12 by claude-desktop: [note] Title (...)`. The
  writer comes first, before any text the note controls; `[` and `]` in a title print as `(`
  and `)`, and a title is one line. The opening notice and the closing "END OF STORED NOTES"
  line carry the same random block id (`SECURITY NOTICE (block 3f9a1c):`), new for each
  output, so a note that copies the closing line cannot match the real one.
- **Change feed**: every entry has `written_by` (the writer as of *that event*) and `note_written_by`
  (who holds the note now). The dashboard shows `written_by`.
- The "WHO WROTE THIS" block JSON-quotes every writer-controlled string in it (`source`, a token
  `created_by`, `imported_written_by`), so a claim cannot read as the server's own wording.
- **References from the import file** (1.13.0): a note brought in from a file that names
  another system's ids for it (see below) says so on `memory_read`, in the "WHO WROTE THIS" line,
  in `monomem why` and in `monomem blame`:
  `the import file said receipt "rcpt-9f31", attempt_id "attempt-003" (not checked by Monomem)`.

## Filtering: ignore yourself, distrust a client

`written_by=X` keeps only notes whose last writer is exactly `X`; `not_written_by=X` drops them.
They exist on `memory_list`, `memory_search`, `memory_tasks` action `list`, `memory_catch_up` (MCP) and `GET /notes`,
`GET /search`, `POST /relevant`, `GET /tasks`, `GET /handoffs`, `GET /catch-up` (REST), the CLI `search`,
`activity` and `activity --follow`, and on the change feed (`memory_catch_up` actions `changes` and `ack`, `GET /changes`, `POST /ack`).
A value may be a bare label or a writer id (`<server_id>/<label>`). They also match a verified
`attested_writer` and `merged_from_writers`, so a restored or merged note is still caught.
`not_written_by` does **not** exclude unknown-writer (`""`) rows, because it cannot tell who wrote
them. Filters run inside the caller's namespace scope, so a pinned token cannot use them to see
another namespace. On the feed `written_by` / `not_written_by` apply to change *events*; the new
`note_written_by` / `not_note_written_by` apply to the note's *current* writer (see
[change-feed.md](./change-feed.md)). A filter you pass is your own choice for one call; a policy that
must hold for every reader is the admin's **distrust list** ([trust.md](./trust.md)), which every read path honours.

## Import and export

Export includes `written_by`, `created_by`, `writer_id` and (if set) `imported_written_by`; a JSON export
also carries the server's id and public key and, per note, a signed attestation ([trust.md](./trust.md)).
An import never trusts the payload's labels on their own: the **importing caller** becomes `written_by` and
`created_by`, and the payload's value is kept in `imported_written_by`, clearly labelled as a claim. The one
exception is a note whose attestation verifies against a key an admin trusts: its original author is then
kept as `attested_writer`. (The stamped `written_by` is still the importer.) Re-importing an export keeps the
original claim. A write the linter held keeps its real author when an admin approves it, in the note **and** in
the change feed (the permanent change-log triggers copy the note's writer).
A note made by merging duplicates is written by whoever ran the merge. Restoring an
unsigned backup flattens history: every note becomes the importer's, and the payload's claims are kept only as
`imported_written_by`, so `not_written_by` hygiene is not meaningful on it. Restoring the database **file**
(`monomem backup`) keeps everything.

**References from the import file.** A file made by another system, such as an agent orchestrator,
may name that system's own ids for it in its header instead of a writer:

```
---
title: Draft prepared
receipt: rcpt-9f31
attempt_id: attempt-003
task_id: task-2026-001
revision: 2
---
```

The other system keeps those ids in its own ledger, so they trace the note back there. A file
import (`monomem import --dir`, with or without `--keep-files` or a writer option, and
`sync --git`) keeps them on the note as `file_refs`: a claim of the file, which Monomem does not
check, and never uses for trust or matching; word search does not see them. Only these names are taken: `receipt`,
`attempt_id`, `task_id`, `run_id`, `trace_id`, `request_id` and `revision`. Each value must be an
id: one word of letters, digits and `. _ : / # @ + = ~ -`, at most 100 characters (UUIDs, hex and
ULIDs fit), or a whole number. No spaces, quotes or brackets, so a value cannot read as Monomem's
own wording. A value that is not an id, and one that looks like a secret (the check a rejection
reason gets: a receipt or a request id can be a real token), is left out, and the import report
names it (never its value). An export carries them (header lines in Markdown, `file_refs` in JSON), and an import reads
them back. They are sealed at rest when encryption is on. A file with references replaces the note's
set; a file with none leaves it as it is. A file that was held for review gets them on the first
import after you approve it.

**From the ledger to the note** (Unreleased). `monomem search --ref rcpt-9f31` lists the notes whose import file gave
that id for itself, newest first; `--ref receipt=rcpt-9f31` looks under one name only. Over REST:
`GET /search?ref=rcpt-9f31` (or `?ref=receipt%3Drcpt-9f31`), with `namespace`, `limit` and
`include_distrusted` as for a search. Only a whole id matches, in the same letter case. A match says
what the file claimed, not that the claim is true: two files can give the same id, and both are listed.
A distrusted writer's note is left out as everywhere else, and so is a forgotten one. A replaced note is
listed with the note that replaced it, because the other ledger still points at the old one. There is no
MCP option for it yet. The ids are sealed at rest when encryption is on, so there is no index: each
lookup reads the references of every imported note in scope that has any. When some do not open (no key, or
another one), the answer says so instead of reading as "no such note".

## Limits (read these)

- Attribution tells you who wrote a note; it does not decide whether to believe them. Since OneMemory 1.4.0 an admin
  can say whom not to believe ([trust.md](./trust.md)), but even then treat every note as untrusted data.
- Anyone with the database file, or any admin key, can change anything. `written_by` guards against
  a *client* lying; it is not tamper-proof against the operator.
- File sync (`export --format md` / `import --dir`) writes notes as whoever runs the command (`cli`);
  front matter (`origin_writer`, `touched_by`) is shown as an unverified claim and never trusted for identity.
- A folder import with `--writer-from git` takes the names git recorded. Anyone can commit under any name, and when you commit for your
  agents, the name is yours; `Co-Authored-By` names are added to the writer set.
- A note keeps at most about 200 writers from imports. Names on your distrust list, the shown writer and the folder's name are never
  the ones left out, and a name that is already there is not dropped for a new one.
- Plaintext: like title and tags, `written_by` is **not** encrypted, so it can be filtered on (see
  [encryption-retention.md](./encryption-retention.md)). It is a label, not note content.
- **Identity is a label.** Two tokens with the same label are the same writer; renaming a token changes who
  new writes are attributed to. Labels from two servers can collide, which is what `writer_id`
  (`<server_id>/<label>`) is for: a filter or rule may use it to say which server.
- **Heartbeat trust** (`memory_tasks` action `runner`): only a note stamped `runner` counts, and its time is the
  server's own timestamp, not the `alive_at` in the body. A runner older than 1.3.4 stamps no marker (`""`);
  since OneMemory 1.4.0 those heartbeats are **no longer believed** unless `MONOMEM_RUNNER_ACCEPT_LEGACY=1` (see [RUNNER.md](https://github.com/calasdan-sketch/monomem/blob/main/docs/RUNNER.md)). Anyone with write access to the database file can still stamp anything.
- **Upgrading while old processes run.** A process still running the pre-1.3.3 code keeps writing
  after another process has upgraded the file: its edits succeed but never touch `written_by`, so the
  note keeps the previous writer's name on the old process's text. Stop every monomem process
  (servers, stdio MCP sessions) before upgrading, then start them again. A database file at schema v13
  is refused by an older build when it is opened, but cannot reach a process that is already running.
- Old rows read `""`. They are never back-filled from `source`, because `source` is forgeable.
  `change_log.actor` (1.3.0) is a separate, older record kept for `exclude_self`.

## Upgrading and rolling back

The first time a database at schema v1 to v13 is opened by OneMemory 1.4.0 (schema v14), Monomem copies it to
`<database>.pre-v18-backup` (a consistent snapshot, still at the old schema), logs the path, and
never overwrites an existing copy. (1.3.3 made `.pre-v13-backup` the same way for v12; an existing one is left alone.) The `monomem recall` hook never upgrades a database: against an older
file it prints nothing and logs one line until a normal command or the server has migrated it.
To roll back: stop every monomem process, put the backup file back as the database (keep the
`-wal` / `-shm` files out of the way), and install the older version. Writes made after the upgrade are
not in the backup.

## Trust policy, writer ids and attestations (built in OneMemory 1.4.x)

The four items once listed here as planned were built in OneMemory 1.4.x (this project's earlier name; not Monomem 1.4.0): per-database writer ids, the admin-managed
`distrust_writers` list, signed Ed25519 attestations for notes moved between servers, and per-target
runner heartbeats. They are described, with what they do **not** prove, in [trust.md](./trust.md) and
[RUNNER.md](https://github.com/calasdan-sketch/monomem/blob/main/docs/RUNNER.md).
