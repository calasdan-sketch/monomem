// Numbered progress for `monomem setup` once the person said yes: "[2/4] Writing your apps' settings ...". A first run can
// sit quiet while files are checked and written; a numbered step says what is happening and how much is left.
export interface StepIO {
  out(s: string): void;
}

/** A printer for `total` steps; each call prints the next number. Never prints past the total (a skipped step is fine). */
export function stepper(io: StepIO, total: number): (what: string) => void {
  let n = 0;
  return (what) => io.out(`\n[${Math.min(++n, total)}/${total}] ${what}`);
}

/** The last line of a setup run: the exact sentence to say first, so the first save goes to Monomem. */
export const TRY_LINE =
  "Done. Try it: restart your AI app, then say:  Save to Monomem: my staging server is on port 8443\n" +
  "      Then, in another chat or app, ask:  What port is my staging server on?";

/** Set when a setup run reaches its end with apps connected (not a cancel, a dry run or "nothing to change"). */
let finished = false;
export const markFinished = (on = true): void => void (finished = on);
export const setupFinished = (): boolean => finished;
