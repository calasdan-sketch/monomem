// Entry point for the command runner: `npm run runner`, and `npm run runner -- init` (once, when you set it up: see
// runner-init.ts). Kept separate from runner.ts so the module can be imported by tests and by other surfaces without
// starting a polling loop as a side effect.
import { setProcessWriter } from "./actor.js";
import { main } from "./runner.js";
import { runnerInit } from "./runner-init.js";

// Everything this process writes (its heartbeat, task outcomes) is stamped
// written_by = "runner". A token can never carry that exact name (it would be
// stored as `token:runner`), which is how runner_status tells a real heartbeat
// from a forged one.
setProcessWriter("runner");
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "init") void runnerInit().then((code) => void (process.exitCode = code));
else if (args.length) {
  // Not echoed: an argument could be anything, a secret pasted by mistake included.
  console.error("[monomem:runner] unknown argument. Use: npm run runner (start it), or npm run runner -- init (once, when you set it up).");
  process.exitCode = 1;
} else main();
