// Error classes shared by the store and its callers. Kept in their own module (1.5.0 store split) so a module that only
// needs to throw or catch one (facts.ts, reserved-tags.ts, src/store/*) does not import store.ts and join an import cycle.
// store.ts re-exports every one of them, so existing `from "./store.js"` imports keep working.

import { describeFindings } from "./lint-describe.js";
import { KeyFileUnreadableError, keyFileProblem } from "./crypto.js";
import type { LintFinding } from "./lint.js";
import type { RejectedBeforeInfo } from "./store/rejections.js";

/**
 * A caller-input error (bad/oversized/secret-bearing data, empty title, stale
 * write). The HTTP layer maps these to 400 with the message shown; anything
 * else is an unexpected fault mapped to a generic 500, so internals never leak.
 */
export class ValidationError extends Error {}

/**
 * A stored note body could not be decrypted (wrong key file, or the row was
 * tampered with / moved). NOT a ValidationError: it is the operator's problem,
 * so the REST layer answers 500 -- but with this clear, id-bearing message
 * instead of a bare "internal error", and never hangs a stream.
 */
export class NoteUnreadableError extends Error {
  /** The key file's path when the cause is that it is missing (not a wrong key or altered data). */
  public readonly missingKey?: string;
  /** The key file could not be read just now: nothing is wrong with the note (REST answers 503; the words name no path). */
  public readonly keyUnreadable?: KeyFileUnreadableError;
  constructor(
    public readonly noteId: number,
    detail: string,
    cause?: unknown
  ) {
    // A missing key file is the likely cause and the one the person can fix: lead with it (1.5.0 final panel).
    super(
      cause instanceof MissingKeyError
        ? `the key file ${cause.keyFile} is missing, so note ${noteId} cannot be read. ${cause.fix}`
        : cause instanceof KeyFileUnreadableError
          ? `note ${noteId} cannot be opened right now: the encryption key file cannot be read (${cause.why}); nothing is wrong with the note. ${cause.temporary ? "Try again in a moment." : "The person who runs Monomem needs to check the key file."}`
          : `note ${noteId} cannot be decrypted (wrong key file, or the stored data was altered): ${detail}`
    );
    if (cause instanceof MissingKeyError) this.missingKey = cause.keyFile;
    if (cause instanceof KeyFileUnreadableError) this.keyUnreadable = cause;
  }
}

/**
 * The key file is missing, or is there but cannot be read: the words for a caller on another machine (MCP, REST), which
 * name no file path, and whether trying again soon can work (REST's Retry-After). Null for any other error.
 */
export function keyProblemForRemote(e: unknown): { message: string; temporary: boolean } | null {
  const unreadable = keyFileProblem(e);
  if (unreadable) return { message: e instanceof NoteUnreadableError ? e.message : unreadable.remote, temporary: unreadable.temporary };
  const note = e instanceof NoteUnreadableError && e.missingKey !== undefined ? e : null;
  if (!note && !(e instanceof MissingKeyError)) return null;
  // A refused write leads with what happened to it; a read says which note could not be opened.
  return {
    message: note
      ? `note ${note.noteId} cannot be opened: Monomem's encryption key file is missing. The person who runs Monomem needs to put the key back.`
      : "Nothing was changed: Monomem's encryption key file is missing, and a note is never stored unsealed next to sealed ones. The person who runs Monomem needs to put the key back.",
    temporary: false,
  };
}

/** The database holds sealed bodies but the key file is gone. `fix` is the next step in plain words. */
export class MissingKeyError extends Error {
  constructor(
    public readonly keyFile: string,
    public readonly fix: string,
    message: string
  ) {
    super(message);
  }
}

/** The missing key file's path when `e` is (or wraps) a missing-key error, else undefined. */
export const missingKeyFile = (e: unknown): string | undefined =>
  e instanceof MissingKeyError ? e.keyFile : e instanceof NoteUnreadableError ? e.missingKey : undefined;

/**
 * A compare-and-swap update was refused because the note moved on since the caller read it
 * (`ifRev` no longer matches). A ValidationError subclass so every surface keeps its message;
 * the REST layer answers 409 so a client can tell "re-read and retry" from "bad request".
 */
export class StaleWriteError extends ValidationError {}
/** A held write another process (or an earlier click) already approved, kept as history or rejected: REST answers 409. */
export const heldHandled = (id: number): StaleWriteError => new StaleWriteError(`held write ${id} was already handled (approved, kept as history or rejected); refresh the list`);

/**
 * A rebuild was requested while another one is already running in this
 * process (single-flight). A ValidationError subclass so every surface maps
 * it to a clean caller-facing error; the REST layer answers 409.
 */
export class RebuildBusyError extends ValidationError {
  constructor() {
    super("a similarity-edge rebuild is already running; retry when it finishes");
  }
}

/**
 * A guarded duplicate-candidate scan (consolidate.ts findCandidatesGuarded)
 * was refused (one already running), cancelled, or ran out of time.
 */
export class CandidateScanError extends ValidationError {}

/**
 * A write held for admin review by the write-time linter (MONOMEM_LINT
 * quarantine policy). A ValidationError subclass so an unaware caller still
 * maps it to a clean caller-facing error; the REST and MCP write paths catch
 * it and report `{ quarantined: { id, reasons } }` instead.
 */
export class QuarantinedError extends ValidationError {
  constructor(
    readonly quarantineId: number,
    readonly findings: LintFinding[],
    /** Set when this exact change was rejected before (store/rejections.ts): when, by whom, and the reason (a field only). */
    readonly rejectedBefore?: RejectedBeforeInfo
  ) {
    // The reason is not in the message: it is someone's words, kept to the structured field.
    super(
      `a person must approve it before it is saved (held write #${quarantineId}: ${describeFindings(findings)})` +
        (rejectedBefore ? `; this exact change was rejected before (${rejectedBefore.at.slice(0, 10)})` : "")
    );
  }
}

/** A write from a writer the flood guard paused (Store.floodGate). Cleared by an operator: `monomem resume <label>`. */
export class WriterPausedError extends ValidationError {}
