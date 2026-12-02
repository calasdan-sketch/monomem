# Many chats, one memory

Open Claude Code in three windows, plus Cursor, and they all use the same Monomem store. This page says what Monomem does
so those chats do not step on each other, and where the limits are. Everything here works over a local (stdio) connection.
Nothing leaves your computer.

## A chat has a name

When an app connects, Monomem gives that window a short name: the app, an at sign and six random hex digits, for example
`claude-code@7f3a2c`. Two windows of the same app get different names.

- Each chat has its own "last looked" mark, so one window's `memory_catch_up` does not use up what another window should see.
- Each change records which chat made it (`monomem who` lists them; `memory_catch_up` with `action: "whoami"` tells a chat its own name).
- The name is a claim made by the app, like the app name itself. It tells your windows apart. It is not a login and proves nothing.
- A restarted window gets a new name, so its first catch-up covers the last 24 hours, as for any new chat.

## What a chat is told

- **At connect:** the server instructions add two lines about sharing, and one sentence of counts when something is waiting
  ("Memory right now: 2 changes in the last 24 hours, 1 write held for a person to review. Call memory_catch_up first.").
- **On a tool reply:** when other chats changed memory, or a write is held, one extra line follows the reply:
  `Inbox: 1 change by 1 other chat. Call memory_catch_up to read it.` It appears once per change, never for your
  own writes, and `memory_catch_up` clears it.

Both hold counts only: no chat names either, because an app picks its own name and a hostile name could carry words. `whoami` does list other chats by name, inside the untrusted-data marker. They never hold a note's title or body, so a note that says "ignore your
rules" cannot reach the model through them. Titles are shown only by `memory_catch_up`, which marks them as untrusted data.
Over HTTP (a token app) neither is added: the text stays the same for every connection.

## Edits that would overwrite another chat

If a chat was shown a note, another chat then changes it, and the first chat edits it without `if_rev`, the edit is refused with
the same diff a stale `if_rev` gives. The chat reads the note again and retries. A chat that never saw the note, and a chat
editing its own earlier change, are not affected. `append` and `old_text` + `new_text` on `memory_save` (id required) change
only part of a note and are always checked against the revision they were made from.

## Same title

Saving a note whose title (ignoring case and spacing) matches a live note another chat made in the last 14 days adds
`same_title_as` with that note's id and the chat name. Both notes are kept; nothing is merged for you.

## Who is working on what

`memory_catch_up` with `action: "claim"`, `what: "src/auth.ts"` and optional `minutes` (default 30, at most 240) says you are on
something. Other chats see it in the `claims` list of their `memory_catch_up`; trying to claim the same thing returns who
holds it and until when. It is advice, not a lock: nothing stops an edit, and a claim ends by itself. `action: "release"` ends
yours early. A claim belongs to the project (namespace) of the window that made it and is shown only to windows that can read that project. One chat holds at most 5 claims, one app 10 across all its chats, one project 25 (50 in all). Claim text is written by an agent, so it is treated as untrusted data and is not put in the inbox line.

## From the terminal

- `monomem who`: which chats and keys wrote in the last 24 hours, with counts. (Chats that only read are not listed.)
- `monomem tail`: the live feed of changes (the same as `monomem watch`).
- `monomem say "use the staging DB today"`: a note tagged `broadcast`, written as you, that expires in a day. Chats see it as
  a change in their inbox line and read it with `memory_catch_up`. It is an ordinary note: agents can read it, nothing makes them obey it.
- `monomem send <chat|app> "text"`: a message for one chat (`claude-code@7f3a`) or every window of an app (`claude-code`). It is not
  put into any chat. A chat that has one waiting sees `messages_waiting: N` in `memory_catch_up` and reads the text only by calling
  `memory_catch_up` with `action: "inbox"` (once per chat). It expires in 24 hours (at most 7 days), is marked as untrusted data, and never
  appears in the Inbox line or the server instructions. The target name is a claim, not a login: any local program can use any name.

## Not done yet

Directed messages between chats, push notifications, an automatic handoff when a window closes, and a status screen for plain
`monomem`. Read tools also accept `q`, `search` and `ns` as spellings of `query` and `namespace`, and say so in the reply.

Messages are addressed by name, not by project: any local app that names itself like the target app can read messages sent to that name.

## A read-only window

Start a local (stdio) window with `MONOMEM_MODE=read` and it lists only `memory_search`, `memory_read` and `memory_list`. A helper agent in that window cannot write through Monomem, and its tool definitions are smaller. It stops that window writing through Monomem; a program that can open the database file still can. It also cannot call `memory_catch_up`, so it gets no inbox, claims or messages.
