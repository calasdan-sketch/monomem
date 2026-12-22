# Where your data lives, and backups

## Where your data lives

Everything (the database, the main app key, other app keys, the spaces config) lives in `~/.monomem`
(Windows: `%USERPROFILE%\.monomem`). That is outside the program, so `npm update`, an npx cache cleanup or
`monomem update` never touches it. Set `MONOMEM_HOME` to put it somewhere else, or `MONOMEM_DB_PATH` for just the
database. On macOS and Linux the folder is owner-only (`0700`, files `0600`). A from-source git checkout that already
has `./data/state.db` keeps using it. `monomem check --setup` shows which folder is in use.

The program itself is a separate folder. With the download it is `%LOCALAPPDATA%\Programs\Monomem` on Windows,
`~/Applications/Monomem` on a Mac and `~/.local/share/monomem` on Linux; with npm it is wherever npm puts global
packages. Every file Monomem writes, and how to remove it: [footprint.md](./footprint.md). Upgrading or moving from
another tool: [upgrading.md](./upgrading.md), [switching.md](./switching.md).

## Automatic daily backups

While Monomem's server is running (`monomem start`, or "Start Monomem with my computer" in the dashboard's Settings),
or while any app is connected to it over MCP (the usual way), it makes one backup a day in `<data folder>/backups`. Each
connected app looks about a minute after it starts and then every hour; only one copy is made at a time, so several apps
do not repeat the work. It keeps the 7 newest days plus one backup from each of the 4
weeks before them, and deletes older ones. The encryption key is never copied into them. When neither the server nor
any connected app is running, no daily backup is made: `monomem check` says how old your last backup is. Turn them off in the dashboard's
Settings, or with `MONOMEM_AUTO_BACKUP=off` ([configuration.md](./configuration.md)).

## A readable copy every day (plain files)

The daily backup is a database file: you need Monomem to open it. If you want your notes readable without Monomem, turn on
the plain copy:

```bash
monomem backup --plain on        # makes the first copy now, then once a day
monomem backup --plain status    # on or off, where, when it was last made, what was left out
monomem backup --plain now       # refresh it now
monomem backup --plain off --delete   # turn it off and remove the files
```

Each note becomes one Markdown file in `<data folder>/backups/plain-notes/<namespace>/`, next to the database backups. Any
text editor, `grep` or another AI tool can read them. The dashboard's Settings has the same switch ("Keep a readable copy of
my notes"), and `MONOMEM_PLAIN_COPY=on` turns it on for a server you set up with settings. (An app that has its own settings does not see the
server's variables. `monomem backup --plain on` saves the choice for all of them.)

- **It is off by default**, because plain files give up protection the database can have: they are not encrypted, and
  anything that can read the folder can read every note in them.
- **When.** Once a day (UTC), by the server or any connected app, whichever looks first; the same rule as the daily backup.
  Nothing is made while neither runs, and an app looks about two minutes after it starts, so very short sessions alone do not
  refresh it. Turning the daily database backup off does not turn this off.
- **What stays out:** notes labelled `private` (add `--max-sensitivity private` in a terminal to include them, or `public` to
  keep only public ones; `MONOMEM_EXPORT_MAX_SENSITIVITY` can only make it stricter), notes from a writer you distrust, notes
  replaced by a newer one, captured session records, and notes you forgot. Writes held for your approval are not notes yet, so
  they are never in it. `--plain status` counts what was left out (except forgotten notes). A note from outside content that nobody confirmed is included
  with `unconfirmed: true` at the top of its file.
- **If something goes wrong** (a full disk, a file another program holds, a note that cannot be read), the older file stays,
  the copy is tried again within the hour, and `monomem check` and the dashboard's Needs you say so.
- **Docker.** Put `MONOMEM_PLAIN_COPY=on` in `.env`. The files are in the data volume, owned by the container's user
  (uid 1000), readable by that user only. To read them on the host: `docker compose cp monomem:/data/backups/plain-notes .`,
  or mount a folder of your own at `/data` that uid 1000 owns.
- **Forgotten and deleted notes** leave the folder at the next refresh; run `monomem backup --plain now` to remove them at
  once. There is only ever one plain copy, the newest: no older plain copies pile up. (The dated database backups do keep a
  deleted note until they rotate out, up to about 5 weeks.)
- **Encrypted notes.** With `monomem encrypt enable` in use, the plain copy is refused until you run `monomem backup --plain on`
  in a terminal and type yes; the environment variable and the dashboard cannot say that yes for you. Enabling encryption
  later stops the copy and tells you to remove the files that are already there. Turning the copy off forgets that yes and a
  raised label limit.
- **It goes one way.** Changing a file does not change the note. A file you changed is moved to `.kept/` in that folder instead
  of being overwritten or deleted. So is the file of a note the database does not know, after you lost or reset the database
  or restored an older backup: that file may be the only copy left. Monomem never empties `.kept/`, not even with `--delete`
  or when you forget the note; `monomem check` says how many files are in it. To edit notes as files, use `monomem export --format md` and `monomem import --dir`
  ([file-sync.md](./file-sync.md)).
- **Keeping it in git.** Run `git init` in the folder and commit from your own schedule: Monomem rewrites only the files whose
  notes changed and never touches `.git` or files it did not write. Git history then keeps what you forget or delete.
- **Getting notes back from it.** `monomem import --dir <folder>` brings the files into an empty store (after a lost
  database they may already be in `.kept/`: import that folder too). Prefer the database
  backup when you have one: it also holds history, private notes and everything the plain copy leaves out.

## Backing up by hand

```bash
monomem backup --out ~/om-backup     # a consistent copy; safe while the server runs
monomem backup                        # the same, into <data folder>/backups/monomem-backup-<time>
```

With no folder given, `monomem backup` writes into the `backups` folder inside your data folder (beside the automatic daily
ones), never into the system's temporary folder, which the system empties.

`monomem backup` writes `state.db` (through SQLite `VACUUM INTO`) and a `README.txt` that says what is and is not in
the folder. It leaves the keys out unless you ask:

- **The encryption key** (`.key`, only when at-rest encryption is on) is copied only with `--include-key`. **Keep the
  key apart from the backup**: a backup without its key cannot be read, and a backup stored next to its key is not
  protected at all. See [INFRA.md](../INFRA.md#7-backups) and [encryption-retention.md](./encryption-retention.md).
- **The command-task approval key** is copied only with `--include-approval-key`. Without it, command tasks that were
  approved before a restore have to be approved again.
- **The attestation signing key** (`.attest-key`) is copied only with `--include-attest-key`. Without it, a restored
  copy keeps its server id but makes a new signing key, so other servers that trusted the old key must be given the new
  one ([trust.md](./trust.md#setting-it-up-between-two-servers)).

To go back to a backup: `monomem backup restore <folder>` (formerly `monomem restore <folder>`, which still works). It
is a dry run until you add `--yes`, copies your current database aside first and prints the exact command to undo it.
Stop the server and close the apps that use Monomem before you restore.

## JSON export and import

The JSON route works too (it needs the main app key):

```bash
TOKEN=$(cat ~/.monomem/.token)
curl -H "Authorization: Bearer $TOKEN" localhost:8790/export > backup.json   # or: monomem export --format json --out backup.json
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  --data-binary @backup.json localhost:8790/import                           # main (admin) app key only
```

- **Import into an empty store.** `POST /import` does not remove duplicates: importing a backup into a store that
  already holds those notes creates a second copy of each.
- **Exports carry edit history.** Each note exports with its latest text *plus* the earlier versions an edit
  replaced (`history`), so an export grows with how often you rewrote a note, not only with how many notes you have.
  `?history=0` / `--no-history` leaves them out. **An export with history can hold text someone removed on purpose:
  treat it like the database** (see [SECURITY.md](../SECURITY.md)). The change feed's per-edit log is separate: it holds
  titles, never note text, is pruned after 90 days, and is never part of a JSON backup.
- **Exports stream.** `GET /export` and `monomem export --format json` page through the store and write as they go,
  so they use about one page (500 notes) of memory whatever the size of the store.
- **Imports keep the history that exists.** `created_at`, `updated_at`, `source` and the `rev` counter all survive the
  round trip (a note at rev 26 stays at rev 26, so `if_rev` checks and the change feed stay accurate). Imports of more
  than 200 notes finish in seconds and leave the similarity graph to be rebuilt later: the response says so, search
  works straight away, and `monomem tidy edges` brings neighbour ranking back. Imported notes are given meaning-search
  vectors again automatically when semantic search is on.
- Markdown (one file per note, git-friendly) is a separate path: `monomem export --format md --dir ~/memory`; see
  [file-sync.md](./file-sync.md).

## Docker

If you would rather run the server in Docker (for example on a machine that several people share):

```bash
git clone https://github.com/calasdan-sketch/monomem && cd monomem
cp .env.example .env     # set MONOMEM_TOKEN to a long random value (openssl rand -hex 32)
docker compose up -d     # dashboard at http://localhost:8790
```

[two-developers-one-server.md](./two-developers-one-server.md) walks through a shared server step by step.
