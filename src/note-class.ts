// Auto-class of a note by plain word rules. No model, no network, nothing stored: it is worked out when asked.
//   ephemeral  about today / this session / a temporary state ("right now", "for now", "tomorrow", "todo")
//   volatile   a fact that moves: a version, a port, a "currently" status, a date or deadline, "latest"
//   stable     a lasting rule or preference, and also any note with none of those cues (so nothing changes for it)
// When cues clash the more changeable class wins. English only; a heuristic that can be wrong, so it only WORDS advice
// (contradiction.ts) and gives a decay hint. It never archives, hides or ranks anything. See docs/note-classes.md.

export type NoteClass = "stable" | "volatile" | "ephemeral";

const EPHEMERAL = /\b(today|tonight|tomorrow|this (?:morning|afternoon|evening|session)|right now|for now|temporar(?:y|ily)|at the moment|wip|todo|scratch|just for this)\b/i;
const VOLATILE = [
  /\bports?\s+(?:is\s+|are\s+|=\s*|:\s*)?\d{2,5}\b/i,
  /\bv?\d+\.\d+(?:\.\d+)?\b/,
  /\bversion\s+v?\d/i,
  /\b(?:currently|latest|newest|as of|status|pending|in progress|waiting on|working on|deadline|due|sprint|this (?:week|month|quarter)|next (?:week|month)|release)\b/i,
  /\b\d{4}-\d{2}-\d{2}\b/,
];

/** Reads like a rule (never / always / must not): classification cue words must not talk a person out of deciding. */
export const readsLikeRule = (n: { title: string; body: string }): boolean => /\b(?:never|always|must not|do not|don.t)\b/i.test(n.title + " " + n.body.slice(0, 2000));

const ORDER: Record<NoteClass, number> = { stable: 0, volatile: 1, ephemeral: 2 };
/** The more changeable of two classes. */
export const mostChangeable = (a: NoteClass, b: NoteClass): NoteClass => (ORDER[a] >= ORDER[b] ? a : b);

export function classifyNote(n: { title: string; body: string }): { class: NoteClass; reason: string } {
  const text = `${n.title}\n${n.body.slice(0, 2000)}`;
  const e = EPHEMERAL.exec(text);
  if (e) return { class: "ephemeral", reason: `says "${e[0].toLowerCase()}"` };
  for (const re of VOLATILE) {
    const m = re.exec(text);
    if (m) return { class: "volatile", reason: `has a changing fact ("${m[0].toLowerCase().trim()}")` };
  }
  return { class: "stable", reason: "no changing-fact words found" };
}

/** One plain sentence about how long a note of this class tends to stay right. A hint only: nothing expires because of it. */
export function decayHint(c: NoteClass): string {
  return c === "ephemeral"
    ? "notes like this are usually out of date within a couple of days"
    : c === "volatile"
      ? "worth re-checking after about 30 days"
      : "no expiry suggested";
}
