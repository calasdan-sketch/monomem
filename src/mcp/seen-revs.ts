// Auto compare-and-swap for stdio windows. A window remembers the revision of each note it has been shown (read, search,
// list, or its own save). When it later edits a note WITHOUT if_rev and another chat has changed that note since, the edit is
// refused with the diff (same reply as a stale if_rev) instead of silently overwriting. Per connection and in memory only.

/** The tools whose replies show a note's id and revision to the model. catch_up shows titles only, so it does not count. */
export const SEEN_TOOLS: ReadonlySet<string> = new Set(["state_read", "memory_get", "state_search", "state_relevant", "state_list", "state_write"]);

/** Every {id, rev, title} in a reply is a note the model was shown. */
export function collectSeenRevs(payload: unknown, into: Map<number, number>, depth = 0): void {
  if (!payload || typeof payload !== "object" || depth > 6) return;
  if (Array.isArray(payload)) return void payload.forEach((p) => collectSeenRevs(p, into, depth + 1));
  const o = payload as Record<string, unknown>;
  if (typeof o.id === "number" && typeof o.rev === "number" && typeof o.title === "string") into.set(o.id, o.rev);
  for (const v of Object.values(o)) collectSeenRevs(v, into, depth + 1);
}
