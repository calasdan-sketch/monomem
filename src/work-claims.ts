// Soft work claims: "I am working on src/auth.ts for the next 30 minutes". Advisory only, never a lock: a claim does not stop
// anyone from editing anything. It is a note-to-others that expires on its own, so a chat that was closed leaves nothing
// behind. Kept in the store's _meta table (no schema change), one small JSON value per claim, local to this computer.
// The text of a claim is written by an agent, so it is untrusted: it is only ever shown inside memory_catch_up's untrusted
// reply (never in the inbox line or the server instructions, which hold counts and labels only).
import type { Store } from "./store.js";
import { ValidationError } from "./errors.js";
import { deleteMeta, metaRows } from "./store/chat-feed.js";

export const CLAIM_DEFAULT_MINUTES = 30;
export const CLAIM_MAX_MINUTES = 240;
export const CLAIM_MAX_ACTIVE = 50;
/** One chat may hold this many live claims, so a runaway window cannot use up everyone else's share. */
export const CLAIM_MAX_PER_CHAT = 5;
/** One app (the part of the chat label before the @) may hold this many across all its chat labels, and one project this many in total. */
export const CLAIM_MAX_PER_WRITER = 10;
export const CLAIM_MAX_PER_NS = 25;
const PREFIX = "workclaim:";
const WHAT_MAX = 120;

export interface WorkClaim {
  what: string;
  /** The chat label that holds it (a claim by the app, not a login). */
  by: string;
  until: string;
  /** The project (namespace) of the window that made it; "" for a window not locked to one. Older claims have none. */
  ns?: string;
}

const keyOf = (what: string, ns = ""): string => PREFIX + ns + "" + what.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

function cleanWhat(what: unknown): string {
  // eslint-disable-next-line no-control-regex
  const w = typeof what === "string" ? what.normalize("NFKC").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim() : "";
  if (!w) throw new ValidationError('"what" is required: the file or task you are working on, e.g. "src/auth.ts"');
  if (w.length > WHAT_MAX) throw new ValidationError(`"what" is at most ${WHAT_MAX} characters`);
  return w;
}

function parse(raw: string | null): WorkClaim | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as WorkClaim;
    return typeof c.what === "string" && typeof c.by === "string" && typeof c.until === "string" ? c : null;
  } catch {
    return null;
  }
}

/** Every claim that has not run out, newest expiry last. Expired ones are removed here. `namespaces`: only claims made in those projects. */
export function activeClaims(store: Store, now = Date.now(), namespaces?: readonly string[]): WorkClaim[] {
  const rows = metaRows(store, PREFIX);
  const live: WorkClaim[] = [];
  for (const r of rows) {
    const c = parse(r.value);
    if (c && Date.parse(c.until) > now) {
      if (!namespaces || namespaces.includes(c.ns ?? "")) live.push(c);
    }
    else deleteMeta(store, r.key);
  }
  return live.sort((a, b) => a.until.localeCompare(b.until));
}

export type ClaimResult = { claimed: true; what: string; until: string; renewed?: true } | { claimed: false; what: string; held_by: string; until: string };

/** Take or renew a claim. Someone else's live claim is not taken: the reply says who holds it and until when. */
export function claimWork(store: Store, chat: string, whatIn: unknown, minutesIn?: unknown, now = Date.now(), ns = ""): ClaimResult {
  const what = cleanWhat(whatIn);
  const m = typeof minutesIn === "number" && Number.isFinite(minutesIn) ? Math.round(minutesIn) : CLAIM_DEFAULT_MINUTES;
  const minutes = Math.min(CLAIM_MAX_MINUTES, Math.max(1, m));
  const key = keyOf(what, ns);
  const live = activeClaims(store, now);
  const cur = live.find((c) => keyOf(c.what, c.ns ?? "") === key);
  if (cur && cur.by !== chat) return { claimed: false, what: cur.what, held_by: cur.by, until: cur.until };
  if (!cur && live.length >= CLAIM_MAX_ACTIVE) throw new ValidationError(`${CLAIM_MAX_ACTIVE} claims are already active: release some, or wait for them to expire`);
  if (!cur && live.filter((c) => c.by === chat).length >= CLAIM_MAX_PER_CHAT) throw new ValidationError(`this chat already holds ${CLAIM_MAX_PER_CHAT} claims: release one, or wait for it to expire`);
  const app = (l: string): string => l.split("@")[0];
  if (!cur && live.filter((c) => app(c.by) === app(chat)).length >= CLAIM_MAX_PER_WRITER) throw new ValidationError(`${app(chat)} already holds ${CLAIM_MAX_PER_WRITER} claims: release one, or wait for it to expire`);
  if (!cur && live.filter((c) => (c.ns ?? "") === ns).length >= CLAIM_MAX_PER_NS) throw new ValidationError(`this project already has ${CLAIM_MAX_PER_NS} active claims: release one, or wait for one to expire`);
  const until = new Date(now + minutes * 60_000).toISOString();
  store.setMeta(key, JSON.stringify({ what, by: chat, until, ns } satisfies WorkClaim));
  return { claimed: true, what, until, ...(cur ? { renewed: true as const } : {}) };
}

/** Give a claim back. Only the chat that holds it can; releasing one that is not yours or not there changes nothing. */
export function releaseWork(store: Store, chat: string, whatIn: unknown, now = Date.now(), ns = ""): { released: boolean } {
  const what = cleanWhat(whatIn);
  const key = keyOf(what, ns);
  const cur = activeClaims(store, now).find((c) => keyOf(c.what, c.ns ?? "") === key);
  if (!cur || cur.by !== chat) return { released: false };
  deleteMeta(store, key);
  return { released: true };
}
