# Multi-agent / multi-chat benchmark

Run: `npm run build && node bench/multi-agent/run.mjs` (`--quick` for a short run, `--only 1,5` for some scenarios, `--keep` to keep the temp stores).
No LLM, no network. Each writer is a separate `mcp-stdio` process talking JSON-RPC over stdio to ONE SQLite store in a temp folder. Results go to `bench/multi-agent/results/latest.json`.

The harness is written for Monomem. Other tools can be added later by writing an adapter with the same shape (see the header of `bench/multi-agent/adapter.mjs`). No other tool is installed or run here, so this page makes no comparison.

## Result (full run, 2026-12-01)

Machine: AMD Ryzen 7 9800X3D, 16 threads, Windows 11, Node 24.18. One full run; scenario 7 numbers move by about 20% between runs. Version 1.9.0 build.

| # | Scenario | Result | Numbers |
|---|---|---|---|
| 1 | N = 2, 5, 10 writer processes, one store | PASS | 340/340 saves stored; 0 lost writes, 0 duplicate notes, 0 lost edits. Blind edits from a stale view (5 rounds each): exactly 1 accepted and N-1 refused every round (5/5, 20/20, 45/45 refused); 0 silent overwrites; integrity ok |
| 2 | Time to visibility, writer A to reader B | PASS | 50 notes. Search: p50 2.7 ms, p95 3.6 ms, seen on the first call every time. catch_up: p50 7.3 ms, p95 10.1 ms, seen on the first call every time. Includes B's own call time |
| 3 | Two chats of one app: shared or separate marker | PASS | Separate. Chat names differ (`same-app@17d929`, `same-app@17baa7`); both saw 3/3 new notes; a second call in the same chat saw 0. A reopened window gets a new marker and was shown 3/3 of the earlier notes again |
| 4 | Cross-project leak | PASS (with 2 findings) | 28 scoped searches, 602 hits, 0 from the wrong project; list and change feed: 0 leaks. Finding 1 (wording, fixed): a search with NO namespace returned notes from both projects (50 hits) on an unscoped connection, although the tool text said "Default: default"; the text now says "Omit: all projects" for search, list and catch_up. Finding 2 (by design): `memory_read` by id opens a note from another project on an unscoped local connection; that connection has no project boundary (docs/configuration.md). A token pinned to a project cannot do either: tested over HTTP in test/scope-token-http.test.ts |
| 5 | SIGKILL a writer mid-save (12 kills) | PASS | 476 saves sent, 218 acked, 282 stored (64 committed but killed before the reply). 0 acked saves lost, 0 half notes, 0 duplicates, integrity ok, bystander saved 12/12 right after (slowest 67 ms in this run) |
| 6 | Stale fact | PASS (one open item) | In-place edit: old text shown in 0/15 searches, new text 15/15. Newer separate note: ranked first 15/15, old note also returned 15/15, save reply warned about the older note 15/15. Replace: preview 15/15, agent confirm refused 15/15 by design, so the old note stayed in search 15/15 until a person confirms |
| 7 | Throughput | PASS | See below |

### Scenario 7 numbers (about 500 seed notes, 100 saves and 100 searches per process)

| Writer processes | Saves per sec (group) | Save p50 / p95 | Searches per sec (group) | Search p50 / p95 |
|---|---|---|---|---|
| 1 | 79 | 10.4 / 18.1 ms | 191 | 5.0 / 7.1 ms |
| 2 | 81 | 13.7 / 60.8 ms | 341 | 5.4 / 6.9 ms |
| 5 | 52 | 30.0 / 159.2 ms | 630 | 5.7 / 11.3 ms |
| 10 | 71 | 22.5 / 181.9 ms | 860 | 10.2 / 15.9 ms |
| 10 mixed (5 save + 5 search) | 59 | p95 127.6 ms | 555 | p95 13.6 ms |

Reading it: searches scale with more processes (reads run in parallel). Saves do not: group save rate stays at about 50 to 80 per second no matter how many writers, and save p95 grows from 18 ms to 182 ms. One SQLite file takes one writer at a time, so writers queue. For agents (a few saves a minute each) this is far above need; it would matter for a bulk import done by many processes at once.

A single writer is refused after 500 writes in an hour by the flood guard (the probe saved 500 at 109 per second, the 501st was refused with "paused by the flood guard"). It is a safety limit, it applies per app name, and a person must resume the writer. The benchmark works around it by using several writer names.

## Pass rules (set before the run)

1. Per N: 0 lost writes, 0 failed saves, 0 duplicate titles, 0 lost edits; each blind-edit round exactly 1 accepted and N-1 refused as stale; every accepted edit present in the final text; integrity_check ok.
2. Every note seen by B through search and catch_up within 200 polls; median polls 1.
3. Same-app chats have different marker names and each sees every new note once.
4. 0 notes of project A returned to a chat scoped to project B (search keyword and hybrid, list, change feed), and the reverse; explicit namespace `default` returns neither.
5. integrity ok; 0 half notes (every body keeps its END marker); 0 acked saves lost; 0 duplicates; bystander keeps saving; a fresh server starts and searches.
6. In-place edit leaves no stale text; the newest of two same-subject notes ranks first.
7. 0 errors, every acked save stored, integrity ok, search p95 at most 1000 ms (a sanity ceiling, not a target).

## What this does not show

- stdio only. The HTTP server, tokens and pinned namespaces are not exercised.
- One machine, one full run. An earlier run of scenario 5 on this machine had a bystander save that waited about 3.0 s after a kill (twice); the final run's worst was 67 ms. Treat the tail as variable, not as 67 ms.
- Scenario 6 "newest ranked first": both notes had the same title and words, so it shows the tie is broken toward the newer note, not that a better-matching old note would lose.
- Replacement was never confirmed. By default only a person can confirm (`monomem supersede`); setting `MONOMEM_REPLACE_CONFIRM=agent` would test the confirmed path, but the harness passes only a fixed list of environment variables, so that path is untested.
- Folder-based project scope (`MONOMEM_AUTO_SCOPE`) is untested for the same reason.
- Blind edit protection is shown for a window that was shown the note first (read, search or list). An edit from a window that never saw the note is not covered.
- Windows file locking and SIGKILL behave differently on Linux and macOS; this was run on Windows only.
- Clean room: no other memory tool was installed, run or read for this benchmark.
