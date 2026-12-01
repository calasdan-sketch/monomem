// Partial edits to a note's body: add text to the end, or change one exact piece of text. The caller names the note's id and
// the server computes the new body from the revision it just read; the write is then checked against that revision, so a
// partial edit can never overwrite a change another chat made in between. Nothing is guessed: if the text to change is not
// found, or is found in more than one place, the edit is refused and the note is left as it was.

export type PartialResult = { body: string } | { error: string };

/** The new body for an append / find-and-replace, or the plain-words reason it cannot be made. */
export function partialBody(current: string, givenBody: string | undefined, append: string | undefined, oldText: string | undefined, newText: string | undefined): PartialResult {
  if (givenBody !== undefined) return { error: "send either body (the whole text) or append / old_text+new_text (a part of it), not both. Nothing was changed." };
  if (append !== undefined && (oldText !== undefined || newText !== undefined)) return { error: "send either append or old_text+new_text, not both. Nothing was changed." };
  if (append !== undefined) {
    if (!append.trim()) return { error: "append is empty. Nothing was changed." };
    return { body: current === "" ? append : current + (current.endsWith("\n") ? "" : "\n") + append };
  }
  if (oldText === undefined || newText === undefined) return { error: "old_text and new_text go together: say the exact text to change and what to put there. Nothing was changed." };
  if (oldText === "") return { error: "old_text is empty. Nothing was changed." };
  const first = current.indexOf(oldText);
  if (first < 0) return { error: "old_text was not found in the note (it must match exactly, including spaces and line breaks). Read the note again with memory_read. Nothing was changed." };
  if (current.indexOf(oldText, first + oldText.length) >= 0) {
    let n = 0;
    for (let i = current.indexOf(oldText); i >= 0; i = current.indexOf(oldText, i + oldText.length)) n++;
    return { error: `old_text appears ${n} times in the note: give more of the surrounding text so it matches once. Nothing was changed.` };
  }
  return { body: current.slice(0, first) + newText + current.slice(first + oldText.length) };
}
