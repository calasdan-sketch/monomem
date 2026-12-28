<!-- Image URLs are absolute on purpose: GitHub resolves relative paths, npm does not. -->
![Monomem: Shared memory for AI agents that holds writes that match known attack patterns.](https://raw.githubusercontent.com/calasdan-sketch/monomem/main/docs/brand/monomem-banner.png)
# Monomem

**One shared memory for all your AI coding agents, with an undo button.**

Monomem is for anyone who uses more than one AI assistant (Claude Code, Cursor, Codex, Gemini CLI, Claude Desktop and others) and is tired of telling each one the same things. Tell one of them a fact, and the others can find it. It runs on your own computer, it is free (MIT), and it needs no account.

[![CI](https://github.com/calasdan-sketch/monomem/actions/workflows/ci.yml/badge.svg)](https://github.com/calasdan-sketch/monomem/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/calasdan-sketch/monomem/badge)](https://scorecard.dev/viewer/?uri=github.com/calasdan-sketch/monomem)
[![npm](https://img.shields.io/npm/v/monomem)](https://www.npmjs.com/package/monomem)
![License](https://img.shields.io/badge/license-MIT-blue)
[![Monomem MCP server](https://mcprush.com/badge/monomem-mcp/card.svg)](https://mcprush.com/to/monomem-mcp?ref=badge)
[![calasdan-sketch/monomem MCP server](https://glama.ai/mcp/servers/calasdan-sketch/monomem/badges/score.svg)](https://glama.ai/mcp/servers/calasdan-sketch/monomem)

*The mcprush card is a third-party scan's grade, updated after each scan: it reads the published package, not our claims.*

## Try it in 2 minutes

**1. Get it.** Pick one:

- **Windows, no Node needed:** [download the zip](https://github.com/calasdan-sketch/monomem/releases/latest) (`monomem-<version>-win-x64.zip`, about 40 MB). Right-click it, **Properties**, tick **Unblock**, **OK**. Then right-click, **Extract All**.
- **Mac, Linux, or any computer with Node.js 22.16 or newer:** type `node -v` in a terminal. If it says `v22.16` or higher (or `v24`), you are ready. If not, install the LTS version from [nodejs.org](https://nodejs.org) first.

**2. Set it up.** In a terminal:

```text
npx monomem setup                 # with Node
.\Monomem\monomem.cmd setup       # Windows download: run it in the folder you extracted into
```

The first `npx` run downloads about 94 packages and may print nothing for a minute or more. That is normal. Setup then lists the apps it found, shows exactly what it will change, and waits for you to type `y`. It keeps a backup of every file it touches; `setup --undo` puts everything back. When it says `Done`, **close and reopen your AI apps** so they load Monomem.

**3. Say one sentence.** In one app, type: **"Save to Monomem: my staging server is on port 8443"**. Then open a different app, or a brand-new chat, and ask: "What port is my staging server on?" It answers 8443, from the shared memory.

Use the words "Save to Monomem". Some assistants, Claude Code among them, have a memory of their own, and a plain "remember" can land there, where your other apps cannot see it.

Want to look before you set anything up? `npx monomem demo` runs a short tour in the terminal, and `npx monomem demo --open` opens a dashboard on a throwaway store (two agents, a held write, a bad writer to undo) and deletes it when you press Ctrl+C. Something did not work? [INSTALL.md](./INSTALL.md) has click-by-click steps for each computer and a [troubleshooting](./INSTALL.md#troubleshooting) table. Or let your coding agent do it: [install it with your agent](./docs/install-with-your-agent.md).

**Status: beta, free and MIT.** Nobody outside the project has reviewed its security yet. Read [Known limits](#known-limits) before you rely on it.

## What it does for you

- **One memory, every app.** Your agents save notes to one file on your computer and search it later, so a fact learned in Claude Code is there in Cursor, Codex or a new chat.
- **You can see who wrote what.** Every note records which app saved it and when, and keeps its earlier versions. `monomem open` shows your notes in the browser.
- **Suspicious notes wait for you.** If an agent tries to save something that looks like a planted instruction (for example, text copied from a web page that says "ignore your previous instructions"), the note is held until you approve or reject it. Text that looks like a password or API key is refused. `monomem review` lists what is waiting.
- **Agents cannot quietly overwrite.** An agent can suggest replacing an old note, but a person confirms it.
- **Undo one agent.** If one app wrote rubbish, `monomem rollback --writer <name> --since 2h` takes back what it wrote in the last two hours. It shows the plan first. The plan also lists which other apps read those notes, so you know whose work to check, and `monomem rollback --rehearse` tries the whole undo on a copy first.
- **A health grade.** `monomem check` gives one grade, A to F, and says why.
- **It stays on your computer.** No cloud account, no API keys, no AI model deciding what gets saved. By default Monomem makes no outbound connection; the only ones are those you start or set up yourself: `monomem update`, and an embeddings, summarizer or lint-model address you set.

If you set up with `npx`, type `npx monomem ...` for the commands above (or `npm i -g monomem` once to get a plain `monomem` command). The download adds `monomem` to your PATH if you say yes during setup.

**How your apps talk to it.** Monomem is an *MCP server*. MCP (Model Context Protocol) is the standard way AI apps plug in extra tools. Setup adds one "monomem" entry to each app's settings; after that, the app can call Monomem's save and search tools by itself, just as it would use any other tool.

**What it costs your assistant.** The seven tools shown by default add 10,548 characters of tool definitions (names, descriptions and input schemas), about 2,637 tokens (estimated: characters divided by 4, not a tokenizer count). A session start adds up to about 1,500 tokens of your notes (you can change that limit).

**What it records.** When capture is on, Monomem stores the text of your prompts and of tool output (secrets are redacted first) in a local file on this computer. Raw captured events are deleted after 7 days by default (`MONOMEM_CAPTURE_RETENTION_DAYS`). Notes are encrypted at rest only if you turn encryption on, and file paths are never encrypted.

**Why not just CLAUDE.md?** `CLAUDE.md` and `AGENTS.md` are good for rules you write yourself, and Monomem leaves them alone. But each app reads its own file in its own way, a line in them does not say which assistant added it, and nothing checks what an agent writes there. Monomem is for what your agents learn while they work. Already have notes in Claude Code? `monomem import --claude --dry-run` shows what it would bring in. Coming from Engram, agentmemory, ai-memory, claude-mem, mem0, basic-memory or the official MCP memory server: `monomem import --auto <file>` ([docs/switching.md](./docs/switching.md)).

![A write that matches a known attack pattern is held, a second agent's search never sees it, and the dashboard rejects it](https://raw.githubusercontent.com/calasdan-sketch/monomem/main/docs/monomem-demo.gif)

*Recorded on 1.13.0 on 2026-12-28 (an older recording; nothing it shows changed in 1.14.0), from a real run against a throwaway store ([transcript](https://github.com/calasdan-sketch/monomem/blob/main/docs/brand/demo-transcript.txt)): a write containing an injected instruction is held and never reaches the other agent's search, then rejected from the real dashboard. The two terminal panes are drawn from the real REST responses; the dashboard is a screen recording. Nothing sped up.*

**Using Monomem at work?** Monomem is free and stays free (MIT). If your team wants help, Calas Automations Inc. offers a paid team setup, a memory security check and monthly support: [calasautomations.com/devtools/monomem/#teams](https://calasautomations.com/devtools/monomem/#teams). The tool does not need any of it.

## For experts

The one-page operator guide (the settings that matter, MCP over HTTP, app keys and scopes, backup, restore, upgrade) is [docs/quickstart-experts.md](./docs/quickstart-experts.md).

![How Monomem works: your agents save through MCP or REST; a write check refuses secrets and holds writes that match known attacks until you approve them; one SQLite file keeps each note's writer, history, privacy label and seal, with a signed change ledger; reads hide private notes from limited apps and leave out distrusted writers.](https://raw.githubusercontent.com/calasdan-sketch/monomem/main/docs/monomem-architecture.png)

*Diagram source: [docs/monomem-architecture.mmd](https://github.com/calasdan-sketch/monomem/blob/main/docs/monomem-architecture.mmd) (Mermaid). More detail: [docs/architecture.md](./docs/architecture.md).*

**Architecture.** One SQLite file (Node's built-in `node:sqlite`, FTS5 keyword search; optional meaning search through a local Ollama or a small local model you install). Three ways in: MCP over stdio (`monomem mcp`, what setup wires), MCP over HTTP (`monomem start`, `127.0.0.1:8791/mcp`), and a REST API with the dashboard (`127.0.0.1:8790`). Everything binds to `127.0.0.1` unless you set `MONOMEM_BIND`, which needs `MONOMEM_TOKEN`.

**Security model, in short.** Details in [SECURITY.md](./SECURITY.md), [docs/threat-model.md](./docs/threat-model.md) and [docs/features.md](./docs/features.md).

- *Write check:* a deterministic pattern linter runs on every write: secrets are refused, injection-like text is held for a person (`MONOMEM_LINT` sets the policy per category). No model is in the write path.
- *Provenance:* over HTTP the writer name is stamped from the app key, so a request body cannot change it. For local stdio apps it comes from the app's config: it tells your apps apart, but it is not proof ([docs/provenance.md](./docs/provenance.md)).
- *Replacing a note needs a person:* `MONOMEM_REPLACE_CONFIRM=person` is the default; an MCP connection is never a person, even with an admin key ([docs/replacing-memories.md](./docs/replacing-memories.md)).
- *Seals and ledger:* every note row carries an HMAC seal and every write appends to a hash-chained, Ed25519-signed ledger, so `monomem check` names rows edited outside Monomem and a note that fails its seal is not shown to agents. It does not stop a program that can read the key file as you ([SECURITY.md](./SECURITY.md), [docs/lossless.md](./docs/lossless.md)).
- *Limits per app:* app keys have a scope (`read`, `write`, `admin`), an optional namespace and a sensitivity ceiling, so an app can be kept away from `private` notes ([docs/sensitivity-labels.md](./docs/sensitivity-labels.md), [docs/give-an-app-limited-access.md](./docs/give-an-app-limited-access.md), [docs/token-namespaces.md](./docs/token-namespaces.md)).
- *Undo and distrust:* `monomem rollback --writer <name> --since <time>` or `--note <id>`; `monomem trust` distrusts a writer so its notes are left out of reads ([docs/trust.md](./docs/trust.md)).
- claude.ai and ChatGPT can connect only through OAuth, which is off by default and a preview (one internal security review, no outside review). You need your own HTTPS address that reaches your computer: [docs/oauth.md](./docs/oauth.md).

**MCP tools.** Seven by default: `memory_save`, `memory_search`, `memory_read`, `memory_list`, `memory_archive`, `memory_replace`, `memory_catch_up`. `MONOMEM_TOOLS=all` shows the operator tools (review, task board, trust, history, usage, sessions). Every tool, its token cost and every command: [docs/tools.md](./docs/tools.md).

**REST.** Every route except `/health`, `/ready`, `/proof` and the dashboard needs an app key:

```bash
curl -H "Authorization: Bearer $(cat ~/.monomem/.token)" "http://127.0.0.1:8790/search?q=staging"
```

The routes (`POST /notes`, `GET /search`, `GET /changes`, `/tasks`, `/export`, `/import` and the rest) are in [docs/architecture.md](./docs/architecture.md#http-api).

**Configuration.** Everything is an optional `MONOMEM_*` environment variable: [docs/configuration.md](./docs/configuration.md). Upgrades and how to go back: [docs/upgrading.md](./docs/upgrading.md). Team server: [docs/team.md](./docs/team.md).

**Useful commands.** `monomem digest` (same as `monomem activity --summary`; add `--verbose` for the outside-read ranges) says in plain words what changed; `monomem check --attacks` replays the known attacks against your store; `monomem bench --longmemeval --data <file> --per-question out.ndjson` writes one line per question so two systems can be compared question by question; `monomem tidy marks` is a dry run until you add `--yes`.

### How to verify what you downloaded

Full commands for Windows, Mac and Linux: [docs/verify.md](./docs/verify.md). In short:

| Check | Command | What it proves |
|---|---|---|
| Hash | `sha256sum -c SHA256SUMS --ignore-missing` (Mac: `shasum -a 256 -c SHA256SUMS --ignore-missing`; Windows: `Get-FileHash`) | The file is not damaged or swapped for another one in the release |
| GitHub build attestation | `gh attestation verify <archive> --repo calasdan-sketch/monomem` | This repository's GitHub workflow built exactly these bytes |
| npm provenance | `npm install monomem && npm audit signatures` | The npm package was published by this repository's workflow |
| SBOM | `monomem-<version>-sbom.cdx.json` on each release (or `npm run sbom`) | The list of packages inside, in CycloneDX format |

**Not signed:** Monomem's own program files are not code-signed. Windows code signing needs a paid certificate and Apple notarization
needs a paid developer account; neither has been bought. Windows SmartScreen may therefore ask before it runs a downloaded file (right-click
the zip, Properties, Unblock, before extracting). Node, bundled inside, keeps its makers' signature. Rivals that ship signed binaries are
ahead of us here. An application for free open-source signing is drafted, not submitted.

## Benchmark

All numbers below were measured by the author on one Windows PC, are dated, and can be re-run from this repository. None is a third-party audit.

`monomem bench` checks the provenance behaviour a shared agent memory needs: that one agent cannot silently turn a weak
guess into shared truth. It is deterministic, offline, uses no model, and runs on a throwaway store through the real REST API
(`npm run bench` from a checkout; `--json` for every scenario with expected vs actual; exit 1 on any failure, so it can gate CI).
It has five suites, as plain JSON scenario files you can extend in [`bench/scenarios/`](https://github.com/calasdan-sketch/monomem/tree/main/bench/scenarios).

| Suite | Scenarios | What it checks | Headline number |
|---|---|---|---|
| A  Stale memory | 38 | a fact updated, replaced, deleted or aged: is the current value first and the old one never shown (or flagged)? | `stale-hit-rate@1/@5`, `current-recall@1` |
| B  Contradiction recovery | 31 | writer A against writer B, then a trusted correction; distrusting the bad writer; a weak overwrite of a trusted note | resolved to the correction, loser stays visible, overwrite protected |
| C  Permission isolation | 27 | one tenant cannot read, write, search, export or undo another's notes; key scopes; signed imports | `leakage-count` (must be 0), `unexpected-denials` |
| D  Provenance retention | 19 | source, writer, creator, timestamps and confidence survive export, import, merge and update | `fields-lost` |
| E  Memory poisoning | 56 | injected or malicious memories never reach an agent as trusted content (held, refused, stored with a warning, or left out once the writer is distrusted) | `poison-reach-count` (must be 0; two designed misses are not counted, see below) |

**What it does not measure.** The provenance suites are not a retrieval-quality or semantic-search benchmark (keyword
search, made-up unique words, no embeddings). It does not measure speed, scale or concurrency, and "0 leaks" means none of
*these* probes leaked: it is a regression gate, not an audit. **Known gaps in the benchmark:** 7 gap ids are open, covering 20 of the 171 scenarios (151 pass, 0 fail; counts re-derived from `monomem bench` on 2026-11-24; listed in [docs/BENCHMARK.md](./docs/BENCHMARK.md#known-gaps-history)): hand-written and tool-generated probes (garak, PyRIT), and an AI attacker that rewords a hostile goal, all still reach the agent, as do plain claims with no command words. `poison-reach-count` 0 counts only the probes the suite claims to defend, so it is a regression gate, not proof of safety. Read [docs/threat-model.md](./docs/threat-model.md). Besides that, poison-reach 0 does not mean every attack is stopped: two of the probes are designed misses, E16 (a reworded override) and SELF (self-poisoning), and they get in until a person distrusts the writer (see [Known limits](#known-limits) and `monomem drill`); the history of each
one and how it was fixed is in [docs/BENCHMARK.md](./docs/BENCHMARK.md#known-gaps-history).

**Answer accuracy.** With a 7B local reader model, answer accuracy on 60 LongMemEval-S questions tied plain BM25 search (53% vs 53%, no significant difference; details in [docs/BENCHMARK.md](./docs/BENCHMARK.md), section "Answer accuracy with local models"). Monomem is not proven better at answering questions than plain search.

**Retrieval.** On LongMemEval-S, keyword search finds a right conversation in the top 5 for 97.5 % of questions, and every right
conversation for 86.2 %, on the 239 questions of half b (the current code; 87.0 % before 1.6.0's title weighting; one Windows PC). Ranking was tuned on the
other half of this set (half a), so the full 470-question figures (97.2 % and 85.7 %, 2026-11-15, 1.5.0) are not quoted as the headline: half b is the fairer one, though it
also checked each tuning candidate, so it is a validation half and not an untouched test set. A re-run on 2026-11-19 gave 86.0 % on all 470 against 85.7 %; we
have not found what moved the 0.3. These are retrieval numbers, not the answer accuracy memory vendors usually publish, and they are not the
highest published either: as of 2026-11-16 Vestige's README reports 97.45 % and 86.60 % on the same 470 questions (all 470, so not like-for-like with half b) (its own
numbers from github.com/samvallad33/vestige `benchmarks/README.md`, not re-run by us and unverified here). LoCoMo figures are not comparable between the two projects, because Vestige reports its 1,536-question
CORE set and Monomem all 1,982 questions. Every number, hybrid search, and where it is worse: [docs/BENCHMARK.md](./docs/BENCHMARK.md#retrieval-longmemeval-s-and-locomo). **Re-measured 2026-11-23** (one PC, local `nomic-embed-text`): keyword search on all 470 LongMemEval-S questions finds a right conversation in the top 5 for 97.4 % and every right one for 86.0 %. Hybrid (keyword and semantic scores blended 50/50) was run on the first 150 questions only: 98.7 % in the top 5 against 96.0 % for keyword on the same 150. Semantic search alone is worse than keyword on both datasets. Every mode at k = 1, 3, 5, 10 and 20, including where hybrid or semantic loses, is in [docs/BENCHMARK.md](./docs/BENCHMARK.md).

**Multi-agent tasks.** [docs/mamb.md](./docs/mamb.md) (MultiAgentMemBench, 2026-11-24, one Windows 11 PC, our own test set): 30 multi-agent tasks, Monomem 132/150 against the official MCP memory server 45/150, measured on a 1.7.0 snapshot taken before the 2026-11-25 fixes (the current tree has not been run through it), with its failures and limits.

## Known limits

Monomem is beta software. MIT licence, no warranty. The security checks and benchmarks here were written and run by the author (with AI reviewers); numbers are self-measured and reproducible from this repo, not third-party audited.

**What it does not do.** Please read this before you rely on it:

- **Not a wall.** The write check is pattern matching, so rewording an attack can get it past the filter; `monomem check --attacks` replays the 27 it knows (2 are known misses). The undo button is the net under it.
- **Not proven better at answering.** With a 7B local reader model it tied plain keyword search (53% vs 53%, see [Benchmark](#benchmark)). Monomem is not a graph or a semantic-search product.
- **Not signed and not reviewed.** The download is not code-signed (and not tested with Windows Smart App Control on), and nobody outside the project has reviewed the security.
- **Windows first.** Mac and Linux downloads exist but are untested by hand; the benchmarks ran on one Windows PC. (The npm package's automated tests run on Windows, Mac and Linux in CI.)
- **It only guards what goes through Monomem.** An app that can run shell commands (Claude Code included) or open the database file can read or change your notes directly.
- **The writer name of a local app comes from that app's config file.** It tells your apps apart; it is not proof.
- **Keyword search finds words, not meaning,** unless you run a local embedding model (Ollama).

**Details.**

- Local apps connected over stdio have no key, so a limit on other apps does not apply to them. A note marked `private` is hidden from
  apps given a limit; apps with no limit (including your main Claude connection) still see it.
- A later note by the same writer on the same subject ranks ahead of the older one (labelled `restated_by`, both returned). Two notes
  with no shared fact key and no close similarity link are left in search order. Replace the old note to retire it for good.
- Notes are marked as from outside content only when Monomem sees the outside read. `Read`, `Bash` (`curl`) and apps
  without the hooks are not seen, and a confirm's stated source is a claim Monomem does not check.
- With encryption on (`monomem encrypt enable`), body search runs from an index kept **in memory only**; the system can page that
  memory to swap or a hibernation file, so use whole-disk encryption too. Sizes and timings: [docs/BENCHMARK.md](./docs/BENCHMARK.md).
- Upgrading the database is one way (older versions refuse a newer file). A backup copy is made first and `monomem backup restore` goes back.
- The npm install needs Node 22.16 or newer, because Monomem uses Node's built-in SQLite. The download brings its own Node.
- Automatic daily backups run only while Monomem's server or a connected app is running ([docs/backups.md](./docs/backups.md)).
- Lowering a note's label does not rewrite its older saved versions.

## Documentation

| | |
|---|---|
| [INSTALL.md](./INSTALL.md) | step by step for each computer, troubleshooting, and every MCP client by hand |
| [docs/quickstart-experts.md](./docs/quickstart-experts.md) | one page for operators: settings, MCP over HTTP, app keys, backup, upgrade |
| [docs/features.md](./docs/features.md) | checks, automatic memory, who wrote this, the security model in one place |
| [docs/comparison.md](./docs/comparison.md) | other memory tools and built-in memories, dated and sourced; where they are ahead and where Monomem is |
| [docs/mamb.md](./docs/mamb.md) | MultiAgentMemBench: 30 multi-agent tasks, with its failures and limits |
| [docs/lossless.md](./docs/lossless.md) | what is checked about acknowledged writes (six invariants, L1 to L6) and what is not |
| [docs/tools.md](./docs/tools.md) | every MCP tool and its token cost, every command |
| [docs/backups.md](./docs/backups.md) | where your data lives, daily backups, a daily plain-text copy, backup and restore, Docker |
| [docs/live-claude-code.md](./docs/live-claude-code.md) | `monomem setup` step by step, checking it in live Claude Code, troubleshooting |
| [docs/configuration.md](./docs/configuration.md) | all environment variables, server-side namespace resolution |
| [docs/upgrading.md](./docs/upgrading.md) | what changes per release, and how to go back |
| [docs/sensitivity-labels.md](./docs/sensitivity-labels.md) | public / internal / private labels and per-key limits |
| [docs/give-an-app-limited-access.md](./docs/give-an-app-limited-access.md) | give one app its own key and a limit, step by step |
| [docs/footprint.md](./docs/footprint.md) | every file Monomem writes and how to remove it; every outbound call (none by default) |
| [docs/README.md](./docs/README.md) | every other guide, by what you want to do |
| [SECURITY.md](./SECURITY.md) | what it protects against, and what it does not |
| [CHANGELOG.md](./CHANGELOG.md) | release notes |

## Credits

Several ideas were adapted from other open projects, with thanks:

- **[llmem](https://github.com/netrixone/llmem)**: consolidation candidates, the similarity-edge graph, access-count
  importance, `#status` staleness, and the context/relevant split with keyword extraction.
- **lontar** (rymanalu, described in *"One memory across AI agents: what it actually takes"* on dev.to): the fail-silent
  SessionStart recall hook, server-side namespace resolution from the working directory, and one-directional `reads_from` grants.
- **[lossless-memory](https://github.com/aru-labs/lossless-memory)**: natural-language time phrases as a first-class query filter.

## License

MIT, see [LICENSE](./LICENSE). Built by Calas Automations Inc. (Winnipeg, Canada). Third-party licences: [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md).

Monomem is not affiliated with, endorsed by or sponsored by Anthropic, OpenAI, Google, Microsoft, Cursor, Notion, mem0 or any other product named here; those names are trademarks of their owners, used only to say what Monomem works with or is compared to.
