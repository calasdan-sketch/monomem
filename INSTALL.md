# Install Monomem

This page gets Monomem onto your computer and connects your AI apps to it. It takes a few minutes. Nothing is changed
until you type `y`, every file setup changes is backed up first, and `setup --undo` puts it all back.

**What you will do:** get Monomem (step 1), run setup (step 2), restart your AI apps and check it worked (step 3).

**Which way should I use?**

| Your computer | Easiest way | Needs Node.js? |
|---|---|---|
| Windows (64-bit Intel/AMD) | [The download](#windows-the-download-no-nodejs-needed) | No |
| Mac (Apple silicon or Intel) | [With Node.js](#mac-or-linux-with-nodejs) | Yes, 22.16 or newer |
| Linux (64-bit Intel/AMD) | [With Node.js](#mac-or-linux-with-nodejs) | Yes, 22.16 or newer |
| Windows on ARM, Linux on ARM, Alpine | [With Node.js](#mac-or-linux-with-nodejs), or [Docker](#docker) | Yes (or Docker) |
| Already have Node 22.16 or newer | [With Node.js](#mac-or-linux-with-nodejs) | Yes |

Mac and Linux downloads also exist ([details](#download-no-nodejs-needed)), but nobody has tested them by hand yet, so
Node.js is the recommended way there. The npm package's automated tests run on Windows, Mac and Linux.

## The easy way: `monomem setup`

### Windows: the download (no Node.js needed)

1. Open the [latest release](https://github.com/calasdan-sketch/monomem/releases/latest) and download
   `monomem-<version>-win-x64.zip` (about 40 MB). Optional but recommended: also download `SHA256SUMS` and
   [check the download](#check-the-download-recommended).
2. In your Downloads folder, right-click the zip, choose **Properties**, tick **Unblock** at the bottom, click **OK**.
   (Windows marks files from the internet. Unblocking the zip before you unpack it means Windows normally does not stop to
   ask about `monomem.cmd` later. Monomem is not code-signed yet; see [below](#what-your-computer-may-say-no-code-signing-yet).)
   If there is no **Unblock** box, the file is not marked and you can go on.
3. Right-click the zip again, choose **Extract All**, then **Extract**. Do not run anything from inside the zip.
4. Open the folder you extracted into. You should see a folder named `Monomem`. Right-click an empty part of the window
   and choose **Open in Terminal** (Windows 10: hold Shift, right-click, **Open PowerShell window here**).
5. Type this and press Enter:

   ```powershell
   .\Monomem\monomem.cmd setup
   ```

6. Setup lists the apps it found and the exact lines it will change, then asks. Type `y` and press Enter. It also offers to
   copy Monomem to `%LOCALAPPDATA%\Programs\Monomem`, add a Start menu entry, and add `monomem` to your PATH; each is a
   step in the list you say yes to. Afterwards you can delete the zip and the extracted folder.
7. Go to [step 3: check it worked](#check-it-worked).

### Mac or Linux: with Node.js

1. **Check Node.js.** Open a terminal (Mac: **Terminal** in Applications > Utilities) and type:

   ```bash
   node -v
   ```

   You need `v22.16.0` or newer (`v24` is the current LTS and is fine). If it prints an older version, or
   `command not found`, see [Getting Node.js](#getting-nodejs) and come back.
2. **Run setup:**

   ```bash
   npx monomem setup --dry-run     # optional: shows exactly what it would change; writes nothing
   npx monomem setup               # does it, after you type y
   ```

   **What to expect the first time.** `npx` first downloads Monomem and the packages it needs (about 94 packages). npm
   shows no progress bar for this, so the terminal may sit silent for a minute or more on a slow network. That is normal;
   wait for it. (Before it starts, npm may ask `Ok to proceed? (y)`: type `y`.) Later runs use npm's cache and start in about a second. If it
   is still silent after five minutes, see [Troubleshooting](#troubleshooting).
3. Setup lists the apps it found and the exact lines it will change, then asks. Type `y` and press Enter.
4. Go to [step 3: check it worked](#check-it-worked).

`npx` does not leave a `monomem` command behind. Type `npx monomem <command>` for the commands in these docs, or run
`npm install -g monomem` once to get a plain `monomem` command.

Setup finds Claude Code, Claude Desktop, Cursor, Codex CLI, Gemini CLI, Muse, VS Code, Zed, Windsurf, Devin, Kiro, Cline
CLI, GitHub Copilot CLI, Antigravity, Qwen Code, OpenCode and Kilo Code ([where each keeps its settings](./docs/apps.md)),
adds only the Monomem entry, and can move an old `claude-bridge` entry across keeping your data. To connect one app only:
`setup --only claude-code` (the list of names is in `monomem setup --help`).

To give one app its own key and a limit on what it can see, use `monomem connect <app> --max internal` instead; see
[Give an app limited access](./docs/give-an-app-limited-access.md). Apps wired by hand below (the usual `monomem mcp` way)
run on your computer with no limit, so use `connect` for any app that should not see `private` notes.

### Check it worked

1. **Read the end of setup.** It ends like this (the numbers vary):

   ```text
   [3/3] Checking the install: monomem check --setup
     15 checks passed.
     Verdict: All good. Nothing needs fixing.

   Connected. Restart any assistant that was open, so it picks up the new entry.
   ...
   Done. Try it: restart your AI app, then say:  Save to Monomem: my staging server is on port 8443
   ```

2. **Close and reopen your AI apps.** They read their list of tools only when they start. In Claude Code, close every
   window first.
3. **Look for it in the app.** In Claude Code type `/mcp`: `monomem` should be listed as connected. Other apps show their
   MCP servers in their settings.
4. **Say one sentence.** In one app: **"Save to Monomem: my staging server is on port 8443"**. Then, in a brand-new chat
   or a different app: "What port is my staging server on?". If it answers 8443, the memory is shared. Say "Save to
   Monomem", not just "remember": some assistants, Claude Code among them, keep a memory of their own.
5. **Not sure?** `monomem setup --verify-only` starts each connected app's Monomem entry exactly as the app would, saves
   and finds a test note in a throwaway store, and prints `PASS` or `FAIL` per app. No app restart needed. `monomem check`
   gives an overall grade. (With npx, put `npx` in front.)

To take it all back: `monomem setup --undo`. Your notes are never touched by undo.

### Getting Node.js

Monomem needs Node.js 22.16 or newer because it uses the SQLite database built into Node.

- **Windows and Mac:** go to [nodejs.org](https://nodejs.org), download the **LTS** installer, run it, and accept the
  defaults.
- **Linux:** the version your distribution ships is often too old. The [nodejs.org download page](https://nodejs.org/en/download)
  gives copy-paste commands for a version manager or a package source.
- **Then open a new terminal** (the old one does not see the new Node) and check again with `node -v`.

Cannot upgrade Node right now? This runs setup once with a temporary Node 24, with nothing to install:
`npx -y -p node@24 -p monomem monomem setup`. Your apps still start Monomem with the Node on your computer, so upgrade Node
before relying on it. Or use [Docker](#docker).

## Docker

Docker works where the download does not (Windows on ARM, Linux on ARM, Alpine). Steps are in [docs/backups.md](docs/backups.md#docker): clone the repository, copy `.env.example` to `.env`, set `MONOMEM_TOKEN` to a long random value (`openssl rand -hex 32`), then `docker compose up -d`.

## Upgrading

1. Download: `monomem update` (it checks the SHA-256 and changes nothing if it cannot reach github.com). Global npm
   install: `npm i -g monomem@latest`. With `npx`, the next `npx monomem@latest ...` fetches it.
2. Then everyone: **`monomem setup` again.** If setup ran through `npx`, your apps' entries and hooks name the exact version
   they were set up with (`monomem@1.5.0`); they keep launching that old copy after the upgrade, and once the newer one has
   upgraded the database the old hook returns nothing at session start, without an error. Running setup again points them at
   the new version (it shows the change and asks first).
3. `monomem check --setup` (formerly `monomem doctor`): it warns `... launches monomem X, this is Y` (and says to run `monomem setup`) while an app entry or hook still
   names the old version.

What changes per release, and how to go back: [docs/upgrading.md](./docs/upgrading.md).

## Troubleshooting

The messages below are the ones Monomem prints today. For problems inside Claude Code, see also
[docs/live-claude-code.md](./docs/live-claude-code.md#4-troubleshooting).

| What you see | What to do |
|---|---|
| `npx monomem setup` prints nothing for a long time | The first run downloads about 94 packages with no progress bar. Give it a few minutes. If it never finishes, your network may need a proxy (`npm config get proxy`) or block the npm registry; use the [Windows download](#windows-the-download-no-nodejs-needed) or [Docker](#docker) instead. |
| `Monomem needs Node.js 22.16.0 or newer, and this computer has Node ...` | Install Node 22.16+ or 24 LTS ([Getting Node.js](#getting-nodejs)), open a **new** terminal, check `node -v`, run setup again. Nothing was changed. |
| Windows: "Windows protected your PC" or "Open File - Security Warning" for `monomem.cmd` | The zip was not unblocked. Check it is the file you unpacked, then click **Run** (or **More info**, then **Run anyway**). Or delete the extracted folder, Unblock the zip, and extract again. Do not turn Smart App Control off. |
| Mac: "cannot be opened because Apple cannot check it for malicious software" | Only with the Mac download. **System Settings > Privacy & Security**, scroll down, **Open Anyway**. Or once, in Terminal: `xattr -dr com.apple.quarantine ~/Downloads/Monomem`. |
| Linux: `Permission denied` running `./Monomem/monomem` | Only with the Linux download: `chmod +x Monomem/monomem`. |
| `monomem: command not found` / `'monomem' is not recognized` | With npx, type `npx monomem ...`. With the download, open a **new** terminal after setup added it to your PATH, or run it by its path (`.\Monomem\monomem.cmd` before setup, `%LOCALAPPDATA%\Programs\Monomem\monomem.cmd` after). |
| The app does not list monomem, or shows it as failed | Close the app completely (Claude Code rewrites its settings while it runs), run setup again, reopen the app. `monomem setup --verify-only` shows which entry fails. More: [docs/live-claude-code.md](./docs/live-claude-code.md#4-troubleshooting). |
| `... keeps being rewritten by another program, so the change did not stay` | Close the assistant that owns that file (usually Claude Code or Claude Desktop), then run setup again. |
| The assistant saved the fact but another app cannot find it | It probably went into the assistant's own memory. Say "Save to Monomem: ..." and check with `monomem search "staging"`. |
| Windows: `ENOENT` when an app starts a server you wired by hand | An app that starts the server without a shell cannot run the bare `monomem` command. Run `monomem setup`, which writes the full path, or use `"command": "cmd", "args": ["/c", "monomem", "mcp"]`. |
| `port 8790 is already in use -- is Monomem (or something else) already running?` | Monomem is probably running already: `monomem stop`. Or pick another port with `MONOMEM_PORT=<port>` (`MONOMEM_MCP_PORT` for 8791). |
| `database problem at ...: the file is locked` | Another Monomem is probably running. `monomem stop`, close the apps that use it, wait a moment, try again. |
| `... is at schema vN, which is newer than this version` | The database was upgraded by a newer Monomem. Install the newest version (`monomem update`, or `npm i -g monomem@latest`). |
| `Refused: keys add ... a person must run it in a terminal` | Commands that lower protection need a person at a real terminal who types a confirmation, so an agent cannot run them for you. Run it yourself in a terminal. |
| Anything else | `monomem check` (a grade and what needs a look) and `monomem check --setup` (Node, database, app keys, hooks). Then [open an issue](https://github.com/calasdan-sketch/monomem/issues) with that output. |

---

## Download (no Node.js needed)

Each [GitHub release](https://github.com/calasdan-sketch/monomem/releases) carries one archive per computer:

| Computer | File |
|---|---|
| Windows (64-bit Intel/AMD) | `monomem-<version>-win-x64.zip` |
| Mac with Apple silicon (M1 or newer) | `monomem-<version>-darwin-arm64.tar.gz` (not yet tested by hand) |
| Mac with an Intel chip | `monomem-<version>-darwin-x64.tar.gz` (not yet tested by hand) |
| Linux (64-bit Intel/AMD, glibc 2.28 or newer) | `monomem-<version>-linux-x64.tar.gz` (not yet tested by hand) |

Not listed: Windows on ARM, Linux on ARM and Alpine (musl). Use npm or Docker there.

It is a normal archive (about 40 MB; about 105 MB once unpacked), not a single program file. Inside is one `Monomem`
folder: Node.js's own official program, so you do not need to install Node (`runtime/monomem-node.exe` on Windows,
`runtime/node` on Mac and Linux: about 96 MB of the folder, copied from nodejs.org after its checksum was checked, its bytes
unchanged; on Windows only its file name is changed, which keeps Node's signature valid; `runtime/SOURCE.txt` says which
build), Monomem's code (`dist/`, with the Monomem icon), these docs and a small launcher (`monomem.cmd` on Windows,
`monomem` on Mac and Linux). Monomem itself is not code-signed (signing costs money we have not spent yet). The only
program in the folder is Node's, which is signed by its makers.

The Windows steps are [above](#windows-the-download-no-nodejs-needed). Double-clicking `monomem` (the file `monomem.cmd`,
shown as "Windows Command Script") in the `Monomem` folder opens your notes in the browser; setup is the terminal command.
On a Mac or Linux, unpack the archive and run `./Monomem/monomem setup` in a terminal.

### What setup does with the download

1. Setup shows its plan and asks before it changes anything. Its first two steps:
   - It copies the folder to its home, so app settings never point into your Downloads folder. No admin rights are needed.
     Windows: `%LOCALAPPDATA%\Programs\Monomem`. Mac: `~/Applications/Monomem`. Linux: `~/.local/share/monomem`.
     On Windows the copy does not keep the download mark, as an installer's files do not, so the Start menu entry opens
     without a warning. The unpacked folder in Downloads keeps its mark.
   - It adds a **Monomem** entry, with the Monomem icon, that opens your notes in the browser: in the Windows Start menu,
     in `~/Applications` on a Mac, and in the Linux applications menu. `monomem setup --undo` and `monomem uninstall`
     remove it.
2. Then it connects your apps as usual. You can delete the downloaded archive and folder afterwards.

Had the npm version? Setup lists moving your apps and hooks from it to this download as a step you say yes to (same data
folder, and `monomem setup --undo` puts them back). After that, `npm rm -g monomem` is safe; until then
`monomem check` warns that an app still runs the npm copy.

To type `monomem` in any terminal, setup offers to add the home folder to your PATH, as one more step in the list you say
yes to: on Windows your per-user PATH (the `Path` value under `HKCU\Environment`, appended, nothing else changed; open a new
terminal afterwards), on Mac/Linux one line marked `# added by monomem setup` in your shell's startup file (`~/.zshrc`,
`~/.bashrc`, `~/.bash_profile` on a Mac, fish's `config.fish`, else `~/.profile`). `monomem setup --undo` and
`monomem uninstall` take out exactly that entry. `--yes` alone leaves PATH alone (add `--path`); `--no-path` skips it. Running `monomem` with no command
shows the help; double-clicking `monomem.cmd` or using the Monomem entry opens your notes (it starts Monomem in
the background, with no window: `monomem stop` ends it).

### Updating the download

`monomem update` downloads the newest release for your computer, checks its SHA-256 against the release's
`SHA256SUMS`, swaps it into the same folder (apps that are open keep working), upgrades your database and restarts the
background service if you set one up. It only ever runs when you type it; nothing updates in the background, and
`monomem update --check` only asks. Restart your apps afterwards. Offline, it says it could not reach github.com and
changes nothing.

### What your computer may say (no code signing yet)

- **Windows.** The zip comes from the internet, so Windows marks it, and **Extract All** passes the mark to every
  unpacked file. `monomem.cmd` is a type of file Windows asks about when it carries the mark; Unblock the zip first (step 2 of
  the [Windows steps](#windows-the-download-no-nodejs-needed)) and it does not. The program that runs is Node's (`runtime\monomem-node.exe`), signed by the OpenJS Foundation:
  Microsoft's documentation says Smart App Control lets signed programs run, and it does not check `.cmd` files
  themselves, only the programs they start. If Windows still blocks `monomem.cmd`, Unblock the zip and extract again. Do
  not turn Smart App Control off. In Task Manager, the Details tab shows `monomem-node.exe`, but the Processes tab still
  shows "Node.js JavaScript Runtime" (that name is inside Node's signed file, which we do not change). We have not yet
  tested this on a computer with Smart App Control switched on.
- **Mac.** A browser download gets a download mark (`com.apple.quarantine`), and macOS Gatekeeper checks marked programs. Node's `runtime/node`
  is signed by its makers; the `monomem` launcher is a plain text script and is not signed. If you see "cannot be opened
  because Apple cannot check it for malicious software" (or "from an unidentified developer"):
  1. Open **System Settings > Privacy & Security**, scroll down, and click **Open Anyway** next to the Monomem message.
  2. Or, in Terminal, remove the mark from the unpacked folder once: `xattr -dr com.apple.quarantine ~/Downloads/Monomem`
  An archive fetched with `curl` gets no such mark at all. We have not yet tested these steps on a Mac.
- **Linux.** No warning. `chmod +x Monomem/monomem` if your unpacker dropped the executable bit.

### Check the download (recommended)

1. Download `SHA256SUMS` from the same release, into the same folder as the archive.
2. Compare:
   - Windows (PowerShell): `Get-FileHash .\monomem-<version>-win-x64.zip -Algorithm SHA256`, then find that value in `SHA256SUMS`.
   - Mac: `shasum -a 256 monomem-<version>-darwin-arm64.tar.gz` (or `-darwin-x64`), then find that value in `SHA256SUMS`.
   - Linux: `sha256sum -c SHA256SUMS --ignore-missing`
3. The checksum only proves the file matches the release. To check that this project's GitHub build made it, use the
   GitHub CLI: `gh attestation verify monomem-<version>-<target>.zip --repo calasdan-sketch/monomem` (or the `.tar.gz`).
4. npm users: `npm audit signatures` checks the package's provenance. Every release also carries an SBOM. All of it, with the
   exact commands for each system and what is not signed: [docs/verify.md](./docs/verify.md).

---

## Doing it by hand

> **Windows:** an app that starts the server without a shell cannot run the bare `monomem` command in the snippets below (error `ENOENT`). Run `monomem setup`, which writes the full path for you, or use `"command": "cmd", "args": ["/c", "monomem", "mcp"]` (adjust the args to match the snippet).

> **Before the by-hand steps** (Node.js 22.16+ or 24 LTS):
> ```bash
> npm install -g monomem
> ```
> That puts the `monomem` command on your PATH; every client below runs
> `monomem mcp`. Your memory lives in `~/.monomem` (override with
> `MONOMEM_HOME`), so it survives upgrades.
>
> **Seven tools are shown by default** (`memory_save`, `memory_search`,
> `memory_read`, `memory_list`, `memory_archive`, `memory_replace`,
> `memory_catch_up`) — enough to save, find, read, archive and safely replace a
> memory and catch up at session start. A client that loads every tool's schema
> up front pays for it on each request, so the operator tools (review, task board, trust, held writes,
> tidy, history, usage, sessions) are opt-in. To switch
> them on, add an `env` block to the client config you are about to edit:
>
> ```json
> {
>   "command": "monomem",
>   "args": ["mcp"],
>   "env": { "MONOMEM_TOOLS": "all" }
> }
> ```
>
> You can name individual tools instead of `all`:
> `"MONOMEM_TOOLS": "memory_sessions,memory_held"`. A 1.5 name in the list
> (such as `memory_index`) turns on the 1.6 tool that answers for it, and
> `"MONOMEM_TOOLS": "legacy-1.5"` shows the 1.5 tool list instead.
> The default seven are always kept, so a typo cannot leave you unable to read
> or write. See [docs/configuration.md](./docs/configuration.md).
>
> Working from a git clone instead? `npm install && npm run build && npm link`
> gives you the same `monomem` command.

---

## Claude Code

```bash
claude mcp add monomem -- monomem mcp
```

## Claude Desktop

Edit `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "monomem": {
      "command": "monomem",
      "args": ["mcp"]
    }
  }
}
```

## Cursor

Create `.cursor/mcp.json` in your project (or the global one in `~/.cursor/`):

```json
{
  "mcpServers": {
    "monomem": {
      "command": "monomem",
      "args": ["mcp"]
    }
  }
}
```

## GitHub Copilot (VS Code)

Create `.vscode/mcp.json` in your project, or use the user one (`MCP: Open User Configuration`; `setup` writes
`%APPDATA%\Code\User\mcp.json` on Windows, `~/Library/Application Support/Code/User/mcp.json` on macOS,
`~/.config/Code/User/mcp.json` on Linux):

```json
{
  "servers": {
    "monomem": {
      "type": "stdio",
      "command": "monomem",
      "args": ["mcp"]
    }
  }
}
```

## Codex CLI

`~/.codex/config.toml` (or `$CODEX_HOME/config.toml`). `setup` adds only this table and leaves the rest of the file as it is:

```toml
[mcp_servers.monomem]
command = "monomem"
args = ["mcp"]
```

With `--capture`, `setup` also writes `~/.codex/hooks.json` (SessionStart, UserPromptSubmit, PostToolUse, Stop). Codex
runs a new hook only after you trust it: type `/hooks` in Codex and approve the Monomem ones.

## Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "monomem": {
      "command": "monomem",
      "args": ["mcp"]
    }
  }
}
```

With `--capture`, `setup` adds hooks under `"hooks"` in the same file (SessionStart, BeforeAgent, AfterTool, AfterAgent, SessionEnd).

## Muse (Meta Muse Code)

`~/.config/muse/settings.json` (or `$XDG_CONFIG_HOME/muse/settings.json`). Muse will not start without
`"schema_version": 1`; `setup` adds it when it is missing. If the file already uses `"mcpServers"`, `setup` keeps that
spelling; otherwise it uses `"mcp_servers"` (Meta's documented key):

```json
{
  "schema_version": 1,
  "mcp_servers": {
    "monomem": {
      "transport": "stdio",
      "command": "monomem",
      "args": ["mcp"],
      "mode": "optional"
    }
  }
}
```

With `--capture`, `setup` adds hooks under `"hooks"` in the same file. Each Monomem hook group holds only its command
(Muse skips a group that has a key it does not know). Muse has not published its hook input fields, so recording there
is best effort.

## Zed

`settings.json` (`%APPDATA%\Zed\settings.json` on Windows, `~/.config/zed/settings.json` elsewhere; `zed: open settings file`):

```json
{
  "context_servers": {
    "monomem": {
      "command": "monomem",
      "args": ["mcp"]
    }
  }
}
```

## Windsurf / Cline / Continue / other MCP agents

They all accept the same stdio launch. Find the client's MCP config and add
a server whose command is `monomem` and whose argument is `mcp`. Example (Windsurf `~/.codeium/windsurf/mcp_config.json`):

```json
{
  "mcpServers": {
    "monomem": {
      "command": "monomem",
      "args": ["mcp"]
    }
  }
}
```

---

## Connect to a shared server (a teammate's setup)

If your team runs one Monomem server (see [docs/team.md](./docs/team.md)), you do not install anything. Your admin gives you
the address (`https://<your host>/mcp`) and your own app key (shown once by `monomem keys add`, formerly `monomem token add`). Every
client sends the key as `Authorization: Bearer <token>`. Keep the key out of files you commit.

**Claude Code**

```bash
claude mcp add --transport http monomem https://<your host>/mcp --header "Authorization: Bearer <token>"
```

Then type `/mcp` in Claude Code: `monomem` should show as connected. A red mark with 401 means the app key is wrong.

**Cursor** (`~/.cursor/mcp.json`, or `.cursor/mcp.json` in a project)

```json
{
  "mcpServers": {
    "monomem": {
      "url": "https://<your host>/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

**Codex CLI** (`~/.codex/config.toml`). Codex supports remote HTTP MCP servers. It reads the token from an environment
variable rather than the file, so set `MONOMEM_TOKEN` in the shell that starts Codex:

```toml
[mcp_servers.monomem]
url = "https://<your host>/mcp"
bearer_token_env_var = "MONOMEM_TOKEN"
```

Other apps that accept a remote MCP URL plus custom headers take the same two values. An app that only accepts a URL and
no headers cannot connect to a token-protected server.

How these were checked: the Authorization header form is tested against Monomem's own `/mcp` endpoint (a client with the header connects
and lists tools; one without it gets 401). The Claude Code command is from its MCP docs, and the Codex keys (`url`,
`bearer_token_env_var`) are from the Codex source. The Cursor file shape was not run here.

## Also reach Claude web & mobile (optional)

Everything above is local. To let Claude on the web or your phone read/write
the **same** store, run the HTTP server and expose it over an HTTPS tunnel —
see [INFRA.md](./INFRA.md) for the Cloudflare Tunnel + token walkthrough.

## Any other app or language

There's also a plain HTTP JSON API (`POST /notes`, `GET /search`, etc.), so
any script or model that can make a web request can use the same store — no
MCP required. See [docs/architecture.md](./docs/architecture.md) for the routes.
