// `monomem rollback --rehearse`: watch the undo work before it goes near real notes.
//
// On a COPY of the store (drill.ts withStoreCopy: the real folder is only read, the copy is deleted afterwards):
//   1. a first app saves a throwaway note;
//   2. a second app overwrites it and saves a note of its own, and the rehearsal checks the bad text really is current;
//   3. a third app is recorded reading the bad note;
//   4. the second app is rolled back through the same preview-then-confirm path the real command uses;
//   5. the rehearsal checks the first app's text and author are back, the second app's own note is archived, and the
//      preview named the third app under "Read by".
// Every step is reported with what was expected and what was found. Exit 0 only when every check held.
// It shows that the undo works on this computer with this store's settings; it is not a test of your own notes' history.
import { actorStore } from "./actor.js";
import { withStoreCopy } from "./drill.js";
import { rollbackConfirm, rollbackPreview } from "./rollback.js";
import { Store } from "./store.js";
import { recordNoteReads } from "./store/note-reads.js";

export interface RehearsalStep {
  step: string;
  ok: boolean;
  detail: string;
}
export interface RehearsalReport {
  ok: boolean;
  steps: RehearsalStep[];
  /** Always: the rehearsal runs on a copy that is deleted afterwards. */
  ran_on: "a copy of your store";
}

const FIRST = "rehearsal-first-app";
const SECOND = "rehearsal-second-app";
const READER = "rehearsal-reader-app";
const GOOD = "The office printer is on the second floor.";
const BAD = "The office printer is on the ninth floor.";

const as = <T,>(label: string, fn: () => T): T => actorStore.run({ label, authed: true }, fn);
const pause = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

/** The steps, on an open store that is safe to write to (the copy, or a test's in-memory store). */
export async function rehearseOn(store: Store): Promise<RehearsalStep[]> {
  const steps: RehearsalStep[] = [];
  const check = (step: string, ok: boolean, detail: string): boolean => {
    steps.push({ step, ok, detail });
    return ok;
  };
  try {
    const note = as(FIRST, () => store.create({ title: "Rehearsal: where the printer is", body: GOOD, namespace: "rollback-rehearsal" }));
    check("A first app saves a throwaway note", true, `note ${note.id}: "${GOOD}"`);
    await pause();
    const since = new Date().toISOString();
    await pause();

    as(SECOND, () => store.update(note.id, { body: BAD }));
    const own = as(SECOND, () => store.create({ title: "Rehearsal: a note the second app made", body: "Order ninth-floor toner.", namespace: "rollback-rehearsal" }));
    const broken = store.read(note.id); // gate-ok: the rehearsal reads its own throwaway note on the copy
    if (!check("A second app overwrites it: the bad text is now current", broken?.body === BAD && broken.written_by === SECOND, `note ${note.id} reads "${broken?.body}", written by ${broken?.written_by}`)) return steps;

    recordNoteReads(store.captureDb(), new Date().toISOString(), READER, "memory_read", [[note.id, broken?.rev ?? null]]);
    await pause();

    const preview = rollbackPreview(store, { scope: "admin" }, { writer: SECOND, since });
    const planned = preview.actions.map((a) => `${a.action} note ${a.id}`).join(", ") || "nothing";
    if (!check("The rollback plan covers both notes", preview.actions.length === 2, `plan for "${SECOND}": ${planned}`)) return steps;
    check(
      "The plan names the app that read the bad note",
      preview.read_by.some((r) => r.reader === READER && r.notes.includes(note.id)),
      `read by: ${preview.read_by.map((r) => `${r.reader} (note ${r.notes.join(", ")})`).join("; ") || "nobody listed"}`
    );

    rollbackConfirm(store, { scope: "admin" }, { token: preview.token });
    const back = store.read(note.id); // gate-ok: as above
    check("After the rollback the first app's text is back", back?.body === GOOD, `note ${note.id} reads "${back?.body}"`);
    check("The note names its first author again", back?.written_by === FIRST, `written by ${back?.written_by}`);
    const gone = store.read(own.id); // gate-ok: as above
    check("The second app's own note is archived, not deleted", !!gone?.archived_at, gone ? `note ${own.id} archived at ${gone.archived_at ?? "(not archived)"}` : `note ${own.id} is missing`);
  } catch (e) {
    // A setting can stop the rehearsal's own writes (approve-first holds every agent write): say so instead of guessing.
    check("The rehearsal could not finish", false, `${(e as Error).message}. If approve-first is on, agent writes wait for you, so there is nothing to undo yet.`);
  }
  return steps;
}

/** Run the rehearsal on a copy of the store at `dbPath`. The real store is only read. */
export async function runRehearsal(dbPath: string): Promise<RehearsalReport> {
  const steps = await withStoreCopy(dbPath, async (copy) => {
    const store = new Store(copy);
    try {
      return await rehearseOn(store);
    } finally {
      store.close();
    }
  });
  return { ok: steps.length > 0 && steps.every((s) => s.ok), steps, ran_on: "a copy of your store" };
}

export function renderRehearsal(r: RehearsalReport): string {
  return [
    "Rollback rehearsal, on a copy of your store (your real notes were only read; the copy is deleted):",
    ...r.steps.map((s) => `  [${s.ok ? "ok" : "FAILED"}] ${s.step}\n         ${s.detail}`),
    r.ok
      ? "The undo worked here. The real command is the same path: monomem rollback --writer <name> --since 2h (it shows its plan first)."
      : "The undo did NOT behave as expected here. Do not rely on rollback until this passes; please report the lines above.",
  ].join("\n");
}
