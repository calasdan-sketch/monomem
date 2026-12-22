# Quickstart for experts

One page for people who already know MCP, environment variables and a terminal. Every section points to the full
reference. Commands assume a `monomem` on your PATH (`npm i -g monomem`, or the download after setup's PATH step);
with `npx`, prefix them with `npx`.

## Install and wire

```bash
npm i -g monomem                  # Node 22.16 or newer (Monomem uses node:sqlite)
monomem setup --dry-run           # the plan and the exact lines it would change; writes nothing
monomem setup --yes --no-path     # non-interactive; backs up each file beside it; --undo reverses the run
monomem setup --verify-only       # starts each app's configured entry against a throwaway store: PASS/FAIL per app
```

Useful setup flags: `--only claude-code,cursor`, `--project` (this folder's `.mcp.json`), `--hook`/`--no-hook` (Claude
Code session-start recall), `--capture`/`--no-capture`. Wiring by hand is always `command: monomem`, `args: ["mcp"]`
over stdio: [INSTALL.md](../INSTALL.md#doing-it-by-hand). Every app setup knows: [apps.md](./apps.md).

## Where things live

Data folder `~/.monomem` (Windows `%USERPROFILE%\.monomem`), owner-only on POSIX: `state.db` (one SQLite file), `.token`
(the main app key, always admin), `tokens.json` (extra app keys), `.attest-key` (signing and seal key), `audit.log`,
`backups/`. Move it with `MONOMEM_HOME`, or only the database with `MONOMEM_DB_PATH`. `monomem check --setup` prints the
folder in use. Every file written and how to remove it: [footprint.md](./footprint.md).

## The settings that matter most

All optional. The complete list (a test fails if one is missing): [configuration.md](./configuration.md).

| Variable | Default | What it does |
|---|---|---|
| `MONOMEM_HOME` / `MONOMEM_DB_PATH` | `~/.monomem` / `<home>/state.db` | Data folder / database file |
| `MONOMEM_TOOLS` | the seven default tools | `all` shows the operator tools; or a comma list of tool names |
| `MONOMEM_STDIO_ADMIN_TOOLS` | unset | `1` lets a local stdio agent use held-write, trust and rollback tools. Off on purpose |
| `MONOMEM_LINT` | `secrets=block,injection=quarantine,...` | Write-check policy per category: `block`, `quarantine` (hold for a person), `warn` |
| `MONOMEM_REPLACE_CONFIRM` | `person` | Only a person confirms a replacement; `agent` allows any write key |
| `MONOMEM_BIND` | `127.0.0.1` | Listen address. Anything else is refused unless `MONOMEM_TOKEN` is set |
| `MONOMEM_PORT` / `MONOMEM_MCP_PORT` | `8790` / `8791` | REST + dashboard / MCP over HTTP |
| `MONOMEM_TOKEN` / `MONOMEM_TOKENS` | generated into `.token` / unset | Main (admin) app key / extra scoped keys as JSON (or `tokens.json`) |
| `MONOMEM_ALLOWED_HOSTS` | unset | Host names the server answers under (DNS-rebinding guard); set it behind a tunnel |
| `MONOMEM_STDIO_MAX_SENSITIVITY` | unset | Ceiling (`public`/`internal`/`private`) for keyless stdio apps |
| `MONOMEM_EMBEDDINGS` | off | `on`, `auto` (use Ollama when it answers) or `local`; keyword search otherwise |
| `MONOMEM_CAPTURE` / `MONOMEM_CAPTURE_RETENTION_DAYS` | on once hooks are installed / `7` | Record prompts and tool output (redacted) / days raw events are kept |
| `MONOMEM_AUTO_BACKUP` | on | `off` stops the daily backup |
| `MONOMEM_PLAIN_COPY` | off | `on` also keeps the notes as plain Markdown files, refreshed daily |

## MCP over HTTP

```bash
monomem start        # REST + dashboard on 127.0.0.1:8790, MCP over HTTP on 127.0.0.1:8791/mcp
```

Every request needs an app key as `Authorization: Bearer <key>`; without one, `/mcp` answers 401. Connect Claude Code
to it:

```bash
claude mcp add --transport http monomem http://127.0.0.1:8791/mcp --header "Authorization: Bearer <app key>"
```

Cursor and Codex shapes: [INSTALL.md](../INSTALL.md#connect-to-a-shared-server-a-teammates-setup). Keep it running from
sign-in with `monomem service install` (`--print` shows the unit or task and changes nothing). To reach it from another
machine, set `MONOMEM_BIND` and `MONOMEM_TOKEN` and put an authenticated tunnel or TLS proxy in front; never expose the
plain port: [INFRA.md](../INFRA.md), [team.md](./team.md). claude.ai and ChatGPT need OAuth, which is off by default and
a preview: [oauth.md](./oauth.md).

## App keys and scopes

```bash
monomem keys add --label ci --scope write --namespace team --max internal   # shown once; needs a terminal and a typed yes
monomem keys list                                                          # labels and scopes, never the keys
monomem keys remove ci
monomem connect cursor --restricted                                        # make a limited key and wire one app to it
```

| Scope | Can |
|---|---|
| `read` | search and read |
| `write` | read, save, archive, propose replacements |
| `admin` | also approve held writes, change trust and policy, confirm replacements (REST and dashboard only) |

`--namespace` confines a key to one namespace (a miss looks like "not found"). `--max` is a sensitivity ceiling: the key
never sees notes above it. The server reads keys at start, so restart it after a change. The label is stamped as the
note's writer, and the request body cannot change it. Local stdio apps have no key and no limit unless you set
`MONOMEM_STDIO_MAX_SENSITIVITY`. The main key in `.token` is admin: do not hand it to agents. Details:
[give-an-app-limited-access.md](./give-an-app-limited-access.md), [token-namespaces.md](./token-namespaces.md),
[sensitivity-labels.md](./sensitivity-labels.md).

## Backup and restore

```bash
monomem backup --out ~/monomem-backup       # consistent hot copy (works while the server runs); keys left out
monomem backup restore ~/monomem-backup     # dry run: shows what it would do
monomem backup restore ~/monomem-backup --yes   # copies the current database aside first, prints the undo command
monomem export --format json --out notes.json   # portable JSON (same shape as GET /export)
```

A running server, or any connected app, makes one backup a day in `<data>/backups` (7 daily and 4 weekly kept). With
encryption on, add `--include-key` only if you store the key apart from the backup; `--include-attest-key` keeps the
signing identity. Stop the server and close the apps before a restore. Full guide: [backups.md](./backups.md).

## Upgrade

```bash
monomem update                  # the download: fetches the release, checks its SHA-256, swaps it in
npm i -g monomem@latest         # npm
monomem setup                   # then re-run setup: npx-wired entries name the exact version they were set up with
monomem check --setup           # warns while an app or hook still launches the old version
```

Schema upgrades are one-way. Each makes a verified copy first (`<db>.pre-vN-backup`). Going back, per release:
[upgrading.md](./upgrading.md).

## Health, audit, undo

```bash
monomem check                   # one grade A-F with the reason (exit 0 for A-C, 1 for D-F: fit for CI)
monomem check --attacks         # replays the 27 known attacks against your store (2 are known misses)
monomem review                  # held writes, duplicates, conflicts: what needs a person
monomem audit verify            # walks the signed, hash-chained audit log
monomem rollback --writer stdio:cursor --since 2h --dry-run    # undo one writer; --note <id> for one note
```

The write check is pattern matching, not a wall: a reworded attack can pass it, and anything that can run shell commands
as you can edit the database directly. What is and is not protected: [SECURITY.md](../SECURITY.md),
[threat-model.md](./threat-model.md), [trust.md](./trust.md).

## Full references

[configuration.md](./configuration.md) (every variable) · [tools.md](./tools.md) (every MCP tool, its token cost, every
command) · [architecture.md](./architecture.md) (REST routes, schema) · [features.md](./features.md) ·
[BENCHMARK.md](./BENCHMARK.md) (dated, self-measured numbers) · [upgrading.md](./upgrading.md) · [team.md](./team.md)
