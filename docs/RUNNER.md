# The command runner — controlling your PC from your phone

Monomem on its own is a mailbox. You can drop a note in it from anywhere,
but nothing at home opens the mail. The runner is the other half: a small loop
on your PC that watches for command notes, runs the ones it trusts, and writes
the answer back where your phone can read it.

That is the whole point of the feature. You are in another country, your PC is
at home, and you want it to do something.

## Install: from the repo

The runner is **not** part of the published `monomem` package. A plain
memory install contains no runner code and does not serve the signing page.
It is experimental and not published anywhere. Run it from a clone of this
repository. If enough people ask for it, it will be packaged separately; open
an issue if you want that:

```
git clone https://github.com/calasdan-sketch/monomem.git
cd monomem
npm ci
npm run build
```

## Upgrading from the first version (format v2)

Commands are now signed in format **v2** (canonical JSON instead of
`key=value&key=value` text, which could be ambiguous). The runner accepts v2
only. After updating:

- **Reload the signing page on your phone** (pull to refresh, or clear the
  cached page). An old copy signs v1 and every command is silently ignored.
- Results and the heartbeat are now signed too. Use the page's
  **Check a result** box to confirm a reply really came from your PC.
- The API only serves `/sign` when `MONOMEM_ENABLE_SIGN_PAGE=1` is set.
  `scripts\api.cmd` sets it for you.
- Allowlist entries must use full program paths (see below). An entry the
  runner refuses is named in its console output at startup.

## What it refuses to do

The store can be reached over a public tunnel, so the runner assumes every
note might be from an attacker. Three separate checks must all pass before
anything runs:

1. **It must be signed.** Each command carries an HMAC signature made with a
   secret only you and the PC know. Having a store token is *not* enough to
   run commands — that is a deliberate second lock. Unsigned notes are
   ignored silently, so nobody can use the runner to probe what works.
2. **It must be recent.** Default five minutes. Someone who copies a valid
   command today cannot replay it tomorrow, and a command id never runs twice.
3. **It must be on the allowlist.** There is no "run this text" option. The
   runner never starts a shell itself: it launches the exact program you
   named with a fixed list of arguments. You declare the exact programs it
   may run; anything else is refused in writing so you see the refusal.

Where a command takes a value from you (a repo name, a script name), you also
declare a pattern that value must match completely. That is what stops
something like `repo; rm -rf /` from getting through.

### Rules the allowlist loader enforces

- **Full paths only.** `"file"` must be an absolute path such as
  `C:\Program Files\Git\cmd\git.exe`, so nothing on `PATH` or in the
  working folder can stand in for it. The one exception is a bare `cmd` on
  an entry that takes **no** parameters.
- **Shell programs are special.** `cmd.exe`, `powershell`, `pwsh` and
  `.bat`/`.cmd` files read their own command line and treat characters like
  `& | < > ^ % " ' ; ! ( )` as instructions. So for those programs, an
  entry is refused at startup if a parameter pattern would accept any of
  them, and at run time such a character is refused regardless of the
  pattern. Prefer pointing `"file"` at the real program (`git.exe`,
  `node.exe`) rather than at `cmd /c`.

Refused entries are listed in the runner's console output at startup; the
rest still load.

## Keeping it running after a reboot

    powershell -ExecutionPolicy Bypass -File scripts\install-runner-task.ps1

That registers a Scheduled Task that starts the runner at logon. It
deliberately does not run as administrator — the runner executes whatever the
allowlist names, and that should not come with admin rights by default.

## Setting it up

**1. Pick a secret** and set it on the PC. Without it the runner refuses to
start at all.

```
setx MONOMEM_RUNNER_SECRET "a-long-random-string-you-keep-private"
```

**2. Say what it's allowed to do.** Copy `data/runner-allow.example.json` to
`data/runner-allow.json` and edit it. Start with one harmless action and add
more once you trust it. An empty file means nothing is allowed.

**3. Make its record** (from your clone of the repo, in a terminal; you can
skip this step).

```
npm run build
npm run runner -- init
```

This writes an empty `data/runner-seen.json`. Type `yes` when it asks. The
runner cannot know what ran before the record existed, so for six minutes
from then it refuses any command sent before then or in the minute after
(the same rule as after a lost record: see
[Which commands have been handled](#which-commands-have-been-handled)). Do
it a few minutes before the first start and the first start refuses
nothing. It is safe to run at any time, also after a record was lost. It
does nothing if the record is there, and it refuses while the runner is
running.

**4. Start it.**

```
npm run runner
```

To have it running all the time, use `scripts\install-runner-task.ps1`
(above). Only one copy can run at once — a second one sees the lock and exits.

If you skip step 3, the first start has no record of past commands, so for
six minutes it refuses any command sent before it started or in the minute
after. Wait a minute before you send the first one.

## Sending a command from your phone

Open `https://<your-tunnel>/sign` on the phone. The API serves this page
only when it is started with `MONOMEM_ENABLE_SIGN_PAGE=1` (`scripts\api.cmd`
does that); otherwise `/sign` is a 404. You can also open `docs/sign.html`
as a local file. Enter your runner secret once, pick an
action, and it signs the command on the device — the secret is used there and
never sent to the store. It can either print the JSON for you to paste into a
note, or post it straight to the store if you give it your tunnel URL and a
store token.

The secret and store token are **not** saved unless you tick "remember on
this device", and unticking wipes them. A phone gets lost or lent out.

The same thing from a terminal on the PC:

    npm run runner:sign -- status
    npm run runner:sign -- site-pull repo=calas-site --target WORKSTATION-1
    npm run runner:sign -- __actions --post
    npm run runner:sign -- verify-result "{...result note body...}"

## Is this reply really from my PC?

Anyone who holds a store token can write into the `results` and `runner`
namespaces. So the runner signs every result and every heartbeat with your
runner secret (under a different label from commands, so one can never be
passed off as the other). A note without a valid signature is not from
your PC, whatever it says.

On the phone page, put a command id (or the word `heartbeat`) in **Check a
result**. It fetches the matching notes and tells you whether one is
authentic. You can also paste a note body. On the PC:
`npm run runner:sign -- verify-result -` reads a body from stdin.

What a token holder can still do: delete notes, or put back an *older*
signed copy of the same note (for example the "running" version of a
result, or an old heartbeat, which only ever looks staler). They cannot
make a command look like it succeeded, or make a dead PC look alive now.

## Namespaces and tokens

The runner reads `commands` and writes `results` and `runner` **directly
in its own database file**, not through the API. Your phone, however, goes
through the API with a store token, so:

- The token you use on the phone must be able to **write** to `commands`
  and **read** `results` and `runner`.
- If the API process has namespace resolution turned on
  (`MONOMEM_SPACES`, `MONOMEM_SPACE`, or `data/spaces.json`), every note
  it writes is forced into **that process's own namespace**, whatever the
  page asks for, and reads are limited to it plus its read grants. Commands
  posted from the phone then never land in `commands` and the runner never
  sees them. Namespaces are decided **per API process, not per token**: run
  the API that serves the phone without namespace resolution, or with
  `MONOMEM_SPACE=commands` and a read grant on `results` and `runner`.

## The raw format

Post a note to the `commands` namespace whose body is the signed command.
`buildCommand()` in `src/runner.ts` produces one:

```json
{
  "v": 2,
  "cmd_id": "9f1c...",
  "action": "site-pull",
  "params": {},
  "issued_at": "2026-10-16T15:00:00.000Z",
  "nonce": "4b2e...",
  "sig": "hex-hmac"
}
```

The signature is HMAC-SHA256 with your secret over the text
`monomem-cmd-v2`, a newline, and the command's fields (`v`, `cmd_id`,
`action`, `params`, `target`, `issued_at`, `nonce`) as JSON with keys sorted
and no spaces. Control characters are refused in every field.

Within one poll (30s by default) a note appears in the `results` namespace
titled `result <cmd_id>`, containing the exit code, the output, how long
it took, and a `sig`. Read it from your phone.

## Asking what it can do

You will forget what the allowlist says while you are away. Send the reserved
action `__actions` and the PC replies with every action it accepts and the
parameters each takes. It runs nothing — it just answers.

## Seeing a command in progress

A result note appears the moment a command *starts*, with `"status":
"running"` and the time it began. When the command finishes, that same note
is updated to `ok`, `failed` or `timed_out`.

This matters more than it sounds. If the PC loses power halfway through, the
note stays on `running` forever — so you can tell "it is still working" from
"it died mid-job" from "it never heard me", all from your phone.

## Did it run?

Every signed result also says it plainly, for a phone or a script to read
without parsing the reason: `ran` is `yes`, `no` or `maybe`.

- `yes`: it ran to its end (whatever its exit code).
- `no`: it did not run, and this command id never will on this PC. A copy of
  the same command is refused.
- `maybe`: anything else. It may have run part way, or before a restart, or
  it may still run once. Do not just send it again: look at its first result,
  or at the PC.

When a new command would be refused for the same reason until some time,
`resend_after` gives that time. Every field a result had before is still
there, so an older phone page reads it as before.

| `status` | When | `ran` | `resend_after` |
| --- | --- | --- | --- |
| `running` | It has started and not finished. If it stays the last word, the PC stopped while it ran. | `maybe` | |
| `ok` | It ended with exit code 0. `__actions` answered. | `yes` | |
| `failed` | It ended with another exit code. | `yes` | |
| `failed` | The program could not be started (missing, not runnable). | `no` | |
| `timed_out` | It was stopped at its time limit. | `maybe` | |
| `error` | Its result could not be stored (for example its output looked like a key): `ran` says what that result said. | as the result | |
| `refused` | The allowlist does not allow it, or not with these values. | `no` | |
| `refused` | The record of what ran is full. Its id is kept, so it takes a slot too. | `no` | when an id makes room for one more |
| `refused` | The record was lost at start. It may have run just before the restart. | `maybe` | the start plus one minute |
| `refused` | The record could not be saved. A restart before a save works could still run it once. | `maybe` | when it can no longer run |
| `rejected` | It is too old, or its time is not a time. | `no` | |
| `rejected` | It is dated more than a minute ahead of this PC's clock. Its id is kept (up to a day ahead), so a copy is refused, but if the record is later lost a copy could run once its time comes. | `maybe` | when it can no longer run |
| `rejected` | A copy of a command id this PC has already handled. Its first result says what happened. | `maybe` | |

A note that fails the signature check gets no result at all: answering it
would let anyone with a store token plant results.

## Knowing it's actually listening

Each runner keeps its own note in the `runner` namespace called **runner
heartbeat: <machine name>** (since 1.4.0; one per runner, so a dead PC is never hidden by another PC
that is still beating), updated every few minutes with the time, the host and the
process id. If the heartbeat is stale, the PC is not listening — that is
different from a command being refused, and you can tell the two apart from
across an ocean.

## Is the PC asleep? Commands waiting

Approving a command task from your phone does not wake the PC. If the PC is
off or asleep, the task stays approved and waits. Nothing is lost and nothing
runs early; the runner takes it on its first poll after waking. The catch is
the approval clock: an approval lapses (24 h by default,
`MONOMEM_APPROVAL_TTL_SECONDS`), and an expired one needs an admin to
approve again.

The store tells you instead of leaving you guessing:

```
memory_tasks({ action: "runner" })    # MCP, read scope (formerly runner_status)
GET /runner/status[?namespace=ns]     # REST, read key
monomem runner-status [--json]      # CLI on the machine holding the store
```

It returns the runner's state (`online`, `stale` or `never_seen`), a `targets` list with the same
state and the waiting / expiring / expired counts **for each runner separately** (a command is judged
against the runner it is addressed to, by its `target`), and, for each namespace you
can read: `waiting` (approved, not started), `expiring_soon` (approval ends within an hour),
`expired` (a genuine approval that lapsed before the runner took the task), and the age and id
of the oldest waiting task. Only counts, ages and ids: never command text, parameters, targets or
the host name (`memory_tasks` action `get` is still the only place those are read). Past 2,000 queued approved
tasks the counts are "at least" (`truncated: true`).

**What counts as waiting.** The same rule the runner uses to pick tasks, shared in the code
(`classifyQueuedCommand`): the task is in the one namespace this runner serves
(`MONOMEM_RUNNER_TASK_NAMESPACE`), is addressed to this runner (`target` = its machine name),
carries an approval whose signature checks out, is not leased, and is not expired. A command for another
machine, or in another namespace, is not "waiting" and never triggers the offline notice. The runner
publishes its machine name, task namespace and beat interval in its heartbeat; the server reads them from
there (and falls back to its own `MONOMEM_RUNNER_ID` / `MONOMEM_RUNNER_TASK_NAMESPACE`). A runner
that has never been seen and has no such settings on the server counts nothing: there is nothing to say
which machine the commands are for. Expired approvals are shown even when the runner is online, because
they need a person to approve again. (The runner's rate window is a runtime limit and is not part of the
count.)

When commands are waiting and the runner is not online, or approvals have expired, the same fact is one
line at the top of `memory_catch_up` (`runner_notice`), in the SessionStart recall and on the dashboard, for example:
`Runner offline (last seen 3 h ago): 2 approved commands waiting, 1 expiring within 1 h.`

**How the heartbeat is judged.** The store does not hold the runner secret, so it cannot check the
signature inside the heartbeat. Instead the time is the server's own timestamp of the heartbeat note (the
`alive_at` in the body is ignored, so a wrong clock or a forged body cannot make the runner look alive),
a time in the future is not believed, and only a note stamped `written_by: runner` by the server counts
(an app key holder's note carries their key's label; a key named `runner` is stored as `token:runner`).
A runner older than 1.3.4 stamps no marker; since 1.4.0 that heartbeat is **not believed** (see
"Upgrading the runner" below). This is a strong hint, not a proof:
someone who can write the database file can still fake it; to prove a heartbeat, use the sign page's
"Check a result" with the word `heartbeat`. It is shown to any caller who can read a namespace, because
one runner serves the whole store; only its age and state are shown.

The runner counts as stale after `MONOMEM_RUNNER_STALE_SECONDS` without a heartbeat (default `600`),
and never less than three of its own beat intervals, so setting `MONOMEM_RUNNER_HEARTBEAT_MS` above
200000 does not cause a permanent false "offline". Results are cached for 5 seconds while nothing in the
store changes.

### Per-runner status (1.4.0)

With more than one PC, `memory_tasks` action `runner`, `GET /runner/status` and `monomem runner-status` report each
runner on its own line. The top-level `runner`, `waiting_total`, `expiring_soon_total` and
`expired_total` fields keep their old meaning for older clients: `runner` describes the most worrying
runner that has commands waiting (a stale or never-seen one beats an online one), else the freshest.
A command addressed to a PC that has never beaten is reported under that PC as `never_seen`, not
silently counted against another machine. The offline notice names each affected PC when there is more
than one.

### Upgrading the runner (needed once, for runners older than 1.3.4)

A runner older than 1.3.4 writes its heartbeat with no writer marker, and one shared note. 1.4.0 does
not believe a heartbeat that cannot show it came from the runner process, so such a PC would read as
offline. The fix is only to update the runner on that PC (`npm install` the new version and restart it;
no setting changes, and its approved tasks are untouched). As a stopgap while you roll that out, set
`MONOMEM_RUNNER_ACCEPT_LEGACY=1` on the **server**: marker-less heartbeats then count again, with
the old caveat that anyone able to write a note with an empty writer could forge one (library callers
and rows from before schema v13 have no writer). Remove it once every runner is current.

## Which commands have been handled

The runner keeps its own record on the PC (`data/runner-seen.json`) of every
note it has looked at and every command id it has run. That record decides
what is new, not anything in the store, so someone with a store token cannot
stop a command by marking it `claimed`. (The `claimed` tag is still added as
a hint for you and for cleanup.)

**How long a command id is kept.** A command passes the freshness check
until its issued time plus the freshness window
(`MONOMEM_RUNNER_FRESHNESS_MS`, five minutes). Until then a copy of it still
checks out, so forgetting its id would let it run twice. The record keeps
each id one minute longer than that, as a safety margin. It stores each
command's issued time and works the end out with the settings in force, so
raising the freshness window later keeps old ids longer too.

The record holds 5,000 ids. Past that it drops ids whose time is up, oldest
first. If every id it holds could still pass the check, the runner refuses
new commands and says why in their result note. It never forgets an id
early. That only happens when the flood limits are loosened a lot
(`MONOMEM_RUNNER_MAX_PER_WINDOW` or `MONOMEM_RUNNER_MAX_PER_POLL` raised,
`MONOMEM_RUNNER_WINDOW_MS` or `MONOMEM_RUNNER_POLL_MS` lowered) or the
freshness window is raised a lot. Approved command tasks are recorded too.
A task is already single-use in the store, so the record keeps a task's id
even past 5,000 instead of refusing the task.

**If the record cannot be saved.** The record is written to a new file, flushed
to disk, then put in place of the old one, so a crash never leaves half a
file. When a virus scanner, an indexer or a sync tool holds
`data/runner-seen.json` for a moment, the runner tries again for about a
second (once per poll: if that fails, the rest of the poll does not wait
again). If the save still fails (the file stays held, or the disk is full),
the command is not run, and neither is an approved command task: the result
says why. The command's id is kept as refused, so a copy of it does not run,
and it is written down with the next save that works. Until then only the
running runner knows it, so a restart could still run that command once
while it is fresh. That is why its result says to send it again only after
the time it names (by default six minutes after it was sent), when it can no
longer run. A refused task must be queued and approved again.

**If the record is lost.** The result notes in the store do not stop a
re-run: the runner never reads them back, and a store token can delete them.
So when `data/runner-seen.json` is missing or cannot be read at start, the
runner refuses, for six minutes (one freshness window plus a minute), every
command sent before it started or within a minute after. A command that ran
just before the restart was sent before then, even one dated a minute ahead
of this PC's clock, and it is too old to run by the time the six minutes end.
Each refused command gets a result note that says why and when to send it
again, and its id is kept, so a copy of it is refused too. The rule is
written into the new record, so a second restart within those six minutes
keeps it. If the clock was wrong when the rule was written (it ends more than
six minutes from now), the rule starts again from now instead. A first
start has no record either, so it begins the same way.
`npm run runner -- init` writes a record that starts the same rule at the
moment it runs, so it cannot switch the rule off. Nothing in the store can
stand in for the record: a store token can delete notes, so a store with no
note about a command proves nothing.

**Where the history is.** The record only stops a command from running twice.
It is not a history. What ran, and when, is in the audit log (`audit.log`:
`runner.exec`, `runner.refuse`, `runner.replay`, `runner.reject`; rotated by
size, `MONOMEM_AUDIT_MAX_BYTES` and `MONOMEM_AUDIT_KEEP`) and in the result
notes in the `results` namespace, kept 30 days by default
(`MONOMEM_RUNNER_RETENTION_DAYS`).

If you run more than one runner against the same store, address commands
with `--target` / the page's "Target machine" field. An untargeted command
may be run by every runner that sees it.

## Flood and clutter control

If the signing secret ever leaked, an attacker could queue thousands of valid
commands. The runner executes at most 10 per poll and 60 per ten minutes.
Overflow is **deferred, not refused** — a genuine burst of your own commands
still runs, just spread over a few polls, and nothing is quietly dropped.

Only **verified** commands count toward those limits. Unsigned or forged
notes are looked at at most 200 per poll, recorded as rejected, and never
looked at again, so junk from someone without your secret cannot crowd out
your real commands.

Handled commands and old results are deleted after 30 days, so the namespaces
do not grow forever. Unclaimed commands are never pruned, however old.

## Settings

A number setting must be a whole number in its range (milliseconds where the
name ends in `_MS`). A value such as `5min` stops the runner at start, with
the name of the setting; it is never used.

| Variable | Default | What it does |
| --- | --- | --- |
| `MONOMEM_RUNNER_SECRET` | *(required)* | Signing secret. No secret, no start. |
| `MONOMEM_RUNNER_ALLOW` | *(file)* | Allowlist as JSON, instead of the file. |
| `MONOMEM_RUNNER_NAMESPACE` | `commands` | Where it looks for commands. |
| `MONOMEM_RUNNER_RESULTS_NAMESPACE` | `results` | Where answers are written. |
| `MONOMEM_RUNNER_POLL_MS` | `30000` | How often it checks (1000 - 3600000). |
| `MONOMEM_RUNNER_FRESHNESS_MS` | `300000` | How old a command may be (5000 - 3600000). |
| `MONOMEM_RUNNER_TIMEOUT_MS` | `120000` | Hard limit on any one command (1000 - 86400000). |
| `MONOMEM_RUNNER_HEARTBEAT_MS` | `180000` | Heartbeat refresh (1000 - 86400000). |
| `MONOMEM_RUNNER_MAX_PER_POLL` | `10` | Commands run per poll; the rest wait (1 - 10000). |
| `MONOMEM_RUNNER_MAX_PER_WINDOW` | `60` | Flood ceiling per window (1 - 1000000). |
| `MONOMEM_RUNNER_WINDOW_MS` | `600000` | Length of that window (1000 - 86400000). |
| `MONOMEM_RUNNER_MAX_REJECTS_PER_POLL` | `200` | Unverified notes examined per poll (1 - 100000). |
| `MONOMEM_ENABLE_SIGN_PAGE` | *(off)* | Set to `1` on the **API** process to serve `/sign`. |
| `MONOMEM_RUNNER_RETENTION_DAYS` | `30` | Delete handled notes older than this. `0` keeps everything (0 - 36500). |
| `MONOMEM_RUNNER_PRUNE_EVERY_MS` | `3600000` | Minimum gap between cleanup sweeps (1000 - 604800000). |
| `MONOMEM_RUNNER_STALE_SECONDS` | `600` | Heartbeat age after which `memory_tasks` action `runner` reports the runner stale (30 s - 7 d, and never less than three beat intervals). Set on the **API/MCP** process. |
| `MONOMEM_RUNNER_ID` | machine name | This runner's name, matched against a command's `target`. |

## Honest limits

- The runner can only do what you allowlist. That is the design, not a gap to
  close later — an "run anything" mode would make a signed-note leak
  catastrophic instead of annoying.
- Output stored in a result note is capped (20k characters) and the store's
  secret scanner may refuse a result that looks like it contains a credential.
  You still get a note saying so, never silence.
- It does not run while the PC is off or asleep: an approved command simply
  waits until the PC wakes and the runner polls again, or until the approval
  expires (24 h by default), whichever comes first. You are told: see
  [Is the PC asleep? Commands waiting](#is-the-pc-asleep-commands-waiting).
- It runs commands as whatever user starts it. Do not start it as an
  administrator unless an allowlisted action genuinely needs that.
- After a lost record, commands sent in the first minute after the restart are
  refused too (one that ran just before it could carry such a time), so send
  them again after that minute.
- One case is left after a lost record. If this PC's clock was also set back
  by more than a minute at the restart, a command it ran by the old time is
  not refused. Once the clock reaches the time on that command, a copy of it
  posted by a store-token holder can run again. That needs the record lost,
  the clock moved back and a copied command. Keep the PC's clock set
  automatically.
- The child's environment is trimmed (variables whose names look like secrets, tokens, passwords,
  `_AUTH`, DSNs, connection strings, `SSH_AUTH_SOCK`, `GPG_AGENT*`, `MONOMEM_HOME` / `ONEMEMORY_HOME`, and
  any value of the form `scheme://user:pass@...` are removed), but that is not a sandbox: a command runs
  as the same user as the runner and can read every file that user can, including the Monomem data folder
  and its `.token` file. Allowlist only commands you trust with that.

## Command tasks: the task board in front of the runner

Instead of signing a command on a phone page, you can queue it as a task and
approve it from any admin session. It reaches the same runner, through the
same allowlist.

```
memory_tasks({ action: "put", title: "pull the site", command: { action: "site-pull", params: { repo: "calas-site" } }, target: "WORKSTATION-1" })
        // any write-scope app key: creates a task in status `queued`. It cannot run yet.
memory_tasks({ action: "approve", id: 41, command_hash: "<the command_hash that action get showed>" })
        // ADMIN key only. Read the task first (action get); the approval is refused if the command changed since.
        // the PC's runner runs it within one poll and writes the result onto the task
```

`memory_tasks` is not one of the seven default MCP tools: turn it on with `MONOMEM_TOOLS=memory_tasks` (or `all`).
Its 1.5 names, formerly `task_put`, `task_approve`, `task_get` and `runner_status`, still work for one release.

REST: `POST /tasks` with `command` and `target`, `POST /tasks/:id/approve`
(admin), `GET /tasks/:id`. Pass `approve: true` when creating with an admin
key to do both in one call.

Switch it on at the PC by naming the namespace the runner should watch:

    setx MONOMEM_RUNNER_TASK_NAMESPACE "tasks"
    setx MONOMEM_RUNNER_ID "WORKSTATION-1"

It is **off** until you do. The task must be created in that same namespace
(`namespace: "tasks"` in `memory_tasks` action `put`; with namespace resolution on, the API
writes into its own namespace, so put your runner's namespace there).

### What has to be true before anything runs

1. The task lives in exactly the runner's task namespace. If namespace
   resolution sent it elsewhere, the runner never sees it (it fails closed).
2. `target` equals this runner's own id (`MONOMEM_RUNNER_ID`, else the
   machine name). Tasks for other machines are left alone.
3. An admin approved it. The approval is a MAC, made with a secret that lives
   only inside the store, over the namespace, the task id, a one-time nonce and
   an expiry (default 24 h, `MONOMEM_APPROVAL_TTL_SECONDS`) and a hash of the command, params and target.
   Action `approve` must echo the `command_hash` (or `rev`) the admin read. Editing any of those (through
   action `put` or by hand) voids it; copying the approval tag to another task
   fails; a write-scope app key cannot write the approval tag at all (the `task.*` tags
   are reserved).
4. It is single-use: the approval is removed in the same compare-and-swap write
   that marks the task `running`, before anything executes (so a crash or a lost
   ledger cannot replay it), and the nonce also goes in the runner's local ledger.
   Queueing it again needs a fresh approval.
5. The action is on this PC's allowlist and the params match their patterns,
   exactly as for a command note. No shell is involved (`shell:false`, argv only).
6. The task does not need a person: it is not unconfirmed outside content, not built on a note from a distrusted writer
   and not flagged, unless a person confirmed this version at a terminal (`monomem confirm <id>`). An admin-key or
   dashboard confirm does not count. Approving such a task is refused with that step, and the runner checks again on every
   pass, so a mark or a flag added after approval stops the run (runner status reason `held`). Revoking always works.

Queue hygiene: the runner selects approved tasks in SQL and pages through all of
them, a namespace holds at most 100 queued command tasks
(`MONOMEM_TASK_COMMAND_QUOTA`), and a command task cannot be claimed; approve
and revoke clear any lease. The runner never overrides a lease held by someone else.

The runner signs the command with **its own** secret in memory. The secret is
never stored, never sent to the API, and no token (read, write or admin) can
read it. A low-privilege token can queue a task and nothing more.

**Read-only vs mutating actions:** the allowlist has no read-only flag, so there
is no "safe, skips approval" class. Every command task needs an explicit admin
approval, whatever the action does.

The outcome lands on the task (`status` done / failed, `result` with the exit
code and up to 4,000 characters of output) and, as before, as a signed note in
the `results` namespace.
