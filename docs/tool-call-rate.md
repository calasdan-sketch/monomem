# Do the tool descriptions get the right tool picked?

`test/tool-call-rate.test.ts` runs a scripted check on the seven default tools. It is a guard for wording, **not a measurement of any real model**.

## What it does

- It takes 28 realistic prompts (24 that need a memory tool, 4 that do not, such as "Write a haiku about autumn") from `test/tool-selection-harness.ts`.
- A **stub chooser** picks a tool for each prompt: it counts the words the prompt shares with each tool's description, counts rare words more, and picks none if the overlap is small.
- The test reads the descriptions the server really sends, so editing a description changes the result.
- It fails if the stub gets fewer than 75% right, or if a tool that people ask for by name (save, search, catch up) is found for fewer than 40% of its prompts.
- It also checks the harness can tell good from bad: with the descriptions cut to the tool names, the score must fall by more than 25 points.

## The first honest run

22 of 28 right (79%). The six misses, with the stub's answer:

| Prompt | Wanted | Stub said |
|---|---|---|
| Note that the deploy key rotates every Monday | memory_save | none |
| What did we decide about the database before? | memory_search | none |
| Did we already fix the CORS issue? Search our earlier work | memory_search | memory_save |
| What do we know about the staging server from before? | memory_search | none |
| Retire the outdated notes in favour of the new decision | memory_replace | memory_save |
| Catch me up on what other agents wrote while I was away | memory_catch_up | none |

These misses say the stub cannot match a meaning that uses different words ("catch me up" against "what changed since this app last looked"). A real model reads meaning. So the misses are hints about words people use that the descriptions do not contain, not a prediction of what a model does.

## What is NOT done

- No real model was run. How often Claude or any other model calls a tool for these prompts has **not been measured**. To measure it, give each prompt to a model with the real tool list and count the first tool it calls, several times per prompt.
- The 28 prompts are written by us and are few. They are not a sample of what people type.
- English only.
