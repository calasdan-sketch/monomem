# Stable, changing and short-lived notes

Monomem sorts a note into one of three kinds by looking at its words. It does not use a model, it does not call anything, and it does not store the result: it works the kind out when it is needed.

| Kind | What the words look like | How long it tends to stay right |
|---|---|---|
| short-lived (`ephemeral`) | "today", "right now", "for now", "tomorrow", "todo", "temporarily", "this session" | a couple of days |
| changing (`volatile`) | a version number, a port, "currently", "latest", "status", "waiting on", a date or a deadline | worth re-checking after about 30 days |
| lasting (`stable`) | rules and preferences ("always", "never", "we decided"), and any note with none of the words above | no expiry suggested |

If a note has words from more than one row, the more changeable row wins.

## What it is used for

- **Contradiction advice.** When two notes seem to disagree (`monomem check`, the quality report), the advice depends on the kind. For changing or short-lived facts it says the newer note is probably right. For lasting rules it says a person should decide.
- **A decay hint.** The same sentence says how long a note of that kind usually stays right.

## What it does not do

- It never archives, hides, edits or ranks a note. It only changes the words of advice.
- It reads English only and can be wrong. "The port is 8443" is a fact that can move; "we never use port 22" is a rule. Both have a port in them, and the rules above call both changing.
- A note with no cue counts as lasting, so a note that none of the rules recognise is treated exactly as before.

Note: the class comes from cue words in the note text, so the person or agent who writes a note can steer its class by wording. Treat the class as a hint, not a safety control.

A person or an agent who writes a note can change its class by choosing cue words (for example adding a date). Notes that read like a rule (never, always, must not) always keep the advice "a person should decide", whatever the class.
