// A scripted call-rate harness for tool descriptions. It is NOT a measurement of a real model.
// It feeds realistic prompts to a STUB chooser (plain word overlap with each tool's description, weighted by how rare a word is
// across the descriptions) and checks which tool, if any, the stub would pick. What it can catch: a description edit that drops
// the words a person would use ("remember", "what changed", "full text"), or a tool whose words collide with another's.
// What it cannot say: how often Claude, GPT or any real model calls a tool for these prompts. That needs a real model and is not done.
// See docs/tool-call-rate.md.

export interface ToolDoc { name: string; description: string }
export interface Prompt { text: string; expect: string | null }

/** Words that carry no meaning for the match. */
const STOP = new Set("a an the of to in on for and or is are was be it this that we our my me you your i do did does with at by as from if so not no can will what who how when about up out into than then there their them they have has had just now".split(" "));
const stem = (w: string): string => (w.length > 4 ? w.replace(/(ing|ed|es|s)$/, "") : w);
const tokens = (s: string): string[] => s.toLowerCase().replace(/[^a-z0-9_]+/g, " ").split(" ").filter((w) => w && !STOP.has(w)).map(stem);

/** The stub chooser: highest weighted word overlap; null when nothing overlaps enough (a prompt that needs no memory tool). */
export function chooseTool(tools: readonly ToolDoc[], prompt: string, minScore = 2.5): string | null {
  const docs = tools.map((t) => new Set(tokens(`${t.name.replace(/_/g, " ")} ${t.description}`)));
  const df = new Map<string, number>();
  for (const d of docs) for (const w of d) df.set(w, (df.get(w) ?? 0) + 1);
  const idf = (w: string): number => Math.log(1 + tools.length / (df.get(w) ?? tools.length));
  let best: { name: string; score: number } | null = null;
  tools.forEach((t, i) => {
    let score = 0;
    for (const w of new Set(tokens(prompt))) if (docs[i].has(w)) score += idf(w);
    if (!best || score > best.score) best = { name: t.name, score };
  });
  return best && (best as { score: number }).score >= minScore ? (best as { name: string }).name : null;
}

export const PROMPTS: Prompt[] = [
  { text: "Remember that our staging server runs on port 8443", expect: "memory_save" },
  { text: "Always use tabs in this repo, note that down", expect: "memory_save" },
  { text: "We decided to use Postgres instead of MySQL, save that decision", expect: "memory_save" },
  { text: "Note that the deploy key rotates every Monday", expect: "memory_save" },
  { text: "From now on never push to main directly, remember that preference", expect: "memory_save" },
  { text: "What did we decide about the database before?", expect: "memory_search" },
  { text: "Before you answer, look up what we did earlier about the login bug", expect: "memory_search" },
  { text: "Did we already fix the CORS issue? Search our earlier work", expect: "memory_search" },
  { text: "What do we know about the staging server from before?", expect: "memory_search" },
  { text: "Find the notes where we decided on caching", expect: "memory_search" },
  { text: "Show me the full text of note 12", expect: "memory_read" },
  { text: "Open notes 4 and 7 and read them in full", expect: "memory_read" },
  { text: "The preview of note 31 was cut off, read the whole body", expect: "memory_read" },
  { text: "Show my latest saved notes, newest first", expect: "memory_list" },
  { text: "Browse the saved notes, I have no keyword", expect: "memory_list" },
  { text: "List what is saved so far", expect: "memory_list" },
  { text: "Note 9 is wrong and nothing replaces it, archive it", expect: "memory_archive" },
  { text: "Archive note 22, it is no longer wanted", expect: "memory_archive" },
  { text: "The old port note is outdated: replace notes 3 and 5 with the newer one", expect: "memory_replace" },
  { text: "Retire the outdated notes in favour of the new decision", expect: "memory_replace" },
  { text: "Undo that replace, bring the replaced note back", expect: "memory_replace" },
  { text: "I am starting a session: what changed since I last looked?", expect: "memory_catch_up" },
  { text: "Catch me up on what other agents wrote while I was away", expect: "memory_catch_up" },
  { text: "At the start of the session, what changed and what tasks are open?", expect: "memory_catch_up" },
  // "remember this" / "save this" in everyday words: these must reach Monomem, not the app's own memory (setup tells people
  // to say "Save to Monomem", but most people just say remember or save).
  { text: "Remember this: the build uses pnpm, not npm", expect: "memory_save" },
  { text: "Save this for next time: the client's name is Acme Co", expect: "memory_save" },
  { text: "Keep in mind that I am on Windows", expect: "memory_save" },
  { text: "Don't forget the API base URL is api.example.com", expect: "memory_save" },
  { text: "Remember I prefer short answers", expect: "memory_save" },
  { text: "Save to Monomem: staging is on port 8443", expect: "memory_save" },
  { text: "What is 17 times 23?", expect: null },
  // Save and remember that are NOT about memory: a file, a commit, a reminder to do something now.
  { text: "Save the file and run the build", expect: null },
  { text: "Save my changes to config.ts", expect: null },
  { text: "Commit and push the fix", expect: null },
  { text: "Write a haiku about autumn", expect: null },
  { text: "Run the unit tests and tell me which fail", expect: null },
  { text: "Rename the variable x to count in this function", expect: null },
];

export interface Score { total: number; correct: number; rate: number; misses: Array<{ prompt: string; expected: string | null; got: string | null }> }

export function scoreTools(tools: readonly ToolDoc[], prompts: readonly Prompt[] = PROMPTS): Score {
  const misses: Score["misses"] = [];
  for (const p of prompts) {
    const got = chooseTool(tools, p.text);
    if (got !== p.expect) misses.push({ prompt: p.text, expected: p.expect, got });
  }
  return { total: prompts.length, correct: prompts.length - misses.length, rate: (prompts.length - misses.length) / prompts.length, misses };
}
