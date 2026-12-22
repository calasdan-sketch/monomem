// The everyday commands: add, show, ls, forget, edit. They are the same store calls every other writer uses, so the
// linter, secret refusal, quarantine, flood guard and history all apply. The CLI runs as the machine owner (the
// operator), so it is not limited by sensitivity ceilings; those limit apps, not you.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { SENSITIVITY_LEVELS } from "./sensitivity.js";

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

/** Splits `--flag value` / `--flag=value` / boolean flags from the free words. */
export function parseArgs(args: string[], values: string[], bools: string[]): { flags: Record<string, string | true>; words: string[]; bad?: string } {
  const flags: Record<string, string | true> = {};
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-" || !a.startsWith("--")) {
      words.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = (eq > 0 ? a.slice(2, eq) : a.slice(2));
    if (bools.includes(name)) flags[name] = true;
    else if (values.includes(name)) {
      const v = eq > 0 ? a.slice(eq + 1) : args[++i];
      if (v === undefined) return { flags, words, bad: `--${name} needs a value` };
      flags[name] = v;
    } else return { flags, words, bad: `Unknown option: ${a}` };
  }
  return { flags, words };
}

/**
 * The project a read command (search, relevant, ls) looks in. --namespace / --ns wins; --all-projects looks everywhere; otherwise,
 * with per-project scope on and no spaces map, inside a git repository, it is that repository's project and ONE plain line says so
 * (on stderr with --json, so the JSON stays clean). Scope off, a spaces map, or a folder outside any repository: unchanged (undefined).
 */
export async function scopedReadNamespace(explicit: string | undefined, allProjects: boolean, json: boolean): Promise<{ namespace: string | undefined; scoped: boolean }> {
  if (explicit !== undefined) return { namespace: explicit, scoped: false };
  if (allProjects) return { namespace: undefined, scoped: false };
  const m = await import("./namespace.js");
  if (m.namespaceConfigSource()) return { namespace: undefined, scoped: false };
  const auto = m.resolveAutoScope(process.cwd());
  if (!auto) return { namespace: undefined, scoped: false };
  const line = `Searching only this project ("${auto.namespace}"). To look in every project: add --all-projects`;
  if (json) console.error(line);
  else console.log(line);
  return { namespace: auto.namespace, scoped: true };
}

function readStdin(): string {
  try {
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

export async function addCmd(args: string[]): Promise<void> {
  const usage = 'Usage: monomem add "text" [--title T] [--ns work] [--tag a,b] [--private | --sens public|internal|private] [--outside] [--derived-from <id,id>]   ("-" reads the text from the keyboard or a pipe; --outside: the text came from a web page or other outside source; --derived-from: the notes it was built from)';
  const { flags, words, bad } = parseArgs(args, ["title", "ns", "namespace", "tag", "tags", "sens", "sensitivity", "derived-from"], ["private", "help", "outside"]);
  if (bad) fail(`${bad}\n${usage}`);
  if (flags.help) return void console.log(usage);
  let text = words.join(" ");
  if (text === "-") text = readStdin();
  if (!text.trim()) fail(usage);
  const sens = flags.private ? "private" : ((flags.sens ?? flags.sensitivity) as string | undefined);
  if (flags.private && (flags.sens ?? flags.sensitivity) && flags.sens !== "private") fail("Use either --private or --sens, not both.");
  if (sens !== undefined && !(SENSITIVITY_LEVELS as readonly string[]).includes(sens)) fail(`--sens must be one of: ${SENSITIVITY_LEVELS.join(", ")}`);
  const title = typeof flags.title === "string" ? flags.title : text.replace(/\s+/g, " ").trim().slice(0, 60);
  // No --ns: inside a repo with per-project scope on, save where that repo's apps will recall it (no effect with a spaces map or scope off).
  const namespace = ((flags.ns ?? flags.namespace) as string | undefined) ?? (await (async () => { const m = await import("./namespace.js"); return m.namespaceConfigSource() ? undefined : m.resolveAutoScope(process.cwd())?.namespace; })());
  const tagRaw = (flags.tag ?? flags.tags) as string | undefined;
  const tags = tagRaw ? tagRaw.split(",").map((t) => t.trim()).filter(Boolean) : undefined;
  const derivedRaw = flags["derived-from"] as string | undefined;
  const derived = derivedRaw !== undefined ? derivedRaw.split(",").map((t) => t.trim().replace(/^#/, "")).filter(Boolean) : undefined;
  const { DB_PATH } = await import("./config.js");
  const { Store, ValidationError, QuarantinedError } = await import("./store.js");
  const store = new Store(DB_PATH);
  try {
    store.takeCleanedNotice();
    const n = store.create({ title, body: text, ...(namespace ? { namespace } : {}), ...(tags ? { tags } : {}), ...(sens ? { sensitivity: sens } : {}), ...(flags.outside ? { outside: true } : {}), ...(derived ? { derived_from: derived } : {}), source: "cli" });
    console.log(`Saved #${n.id} "${n.title}" in ${n.namespace}${n.sensitivity === "private" ? " (private)" : ""}.`);
    const cleaned = store.takeCleanedNotice();
    if (cleaned) console.log(`Note: ${cleaned}`);
    if (n.unconfirmed) console.log(`Marked as from outside content: it stays out of session start until you confirm it: monomem confirm ${n.id}`);
    const sim = store.similarNote(n.id);
    if (sim) console.log(`Note: this looks similar to #${sim.id} "${sim.title}". If it is the same thing, update that one instead: monomem edit ${sim.id}`);
    if (n.sensitivity === "private") console.log("Limited apps cannot see this; apps with no limit (including your main Claude connection) still can.\nNext step: monomem connect <app> --max internal   (for the session hook: set MONOMEM_RECALL_MAX_SENSITIVITY=internal)");
  } catch (e) {
    if (e instanceof QuarantinedError) {
      console.log(`Held, not saved: ${e.message}. Review it with: monomem review held`);
      process.exit(3);
    }
    if (e instanceof ValidationError) fail(`Not saved: ${e.message}`);
    throw e;
  } finally {
    store.close();
  }
}

export async function showCmd(args: string[]): Promise<void> {
  const id = Number(args.find((a) => !a.startsWith("--")));
  if (!Number.isInteger(id) || id < 1) fail("Usage: monomem show <id> [--json]");
  const { DB_PATH } = await import("./config.js");
  const { Store } = await import("./store.js");
  const { printable, printableBlock } = await import("./security.js");
  const store = new Store(DB_PATH);
  try {
    const n = store.readVisible(id, { includeDistrusted: true }); // local shell: the machine owner
    if (!n) fail(`No note #${id}.`);
    if (args.includes("--json")) return void console.log(JSON.stringify(n, null, 2));
    const { noteFlags, originText, ORIGIN_PREFIX } = await import("./taint.js");
    const state = n.superseded_by != null ? `  (replaced by #${n.superseded_by})` : n.archived_at ? "  (archived)" : "";
    console.log(`#${n.id} [${printable(n.namespace, 100)}] ${printable(n.title)}${noteFlags(n)}${state}`);
    const tags = n.tags.filter((t) => !t.startsWith(ORIGIN_PREFIX));
    console.log(`label: ${n.sensitivity ?? "internal"}   tags: ${printable(tags.join(", "), 400) || "none"}   written by: ${printable(n.written_by || "unknown", 80)}   version ${n.rev}`);
    for (const l of (await import("./sync/writers.js")).claimLines(n)) console.log(l);
    const origin = originText(n.tags);
    if (origin) console.log(`origin: ${origin}`);
    const pc = (await import("./sync/marks.js")).noteComputer(store, n.id);
    if (pc) console.log(`from computer: ${printable(pc, 60)} (came by file sync)`);
    console.log(`updated: ${n.updated_at}`);
    console.log("");
    console.log(printableBlock(n.body, 20000));
  } finally {
    store.close();
  }
}

export async function lsCmd(args: string[]): Promise<void> {
  const { flags, bad } = parseArgs(args, ["ns", "namespace", "limit"], ["json", "archived", "include-distrusted", "all-projects"]);
  if (bad) fail(`${bad}\nUsage: monomem ls [--ns x | --all-projects] [--limit 20] [--archived] [--include-distrusted] [--json]`);
  const limit = flags.limit === undefined ? 20 : Number(flags.limit);
  if (!Number.isInteger(limit) || limit < 1) fail("--limit must be a whole number, 1 or more.");
  const explicitNs = (flags.ns ?? flags.namespace) as string | undefined;
  const { namespace: ns, scoped } = await scopedReadNamespace(explicitNs, flags["all-projects"] === true, flags.json === true);
  const { DB_PATH } = await import("./config.js");
  const { Store } = await import("./store.js");
  const { printable } = await import("./security.js");
  const store = new Store(DB_PATH);
  try {
    const archived = flags.archived === true;
    const { noteFlags } = await import("./taint.js");
    // --archived also lists notes kept as history (replaced by another note): they are archived too.
    // --include-distrusted: the local shell is the machine owner, as for `recall --include-distrusted` (notes come back marked).
    const withDistrusted = flags["include-distrusted"] === true;
    const query = { ...(ns ? { namespace: ns } : {}), ...(archived ? { archivedOnly: true, includeSuperseded: true } : {}) };
    const page = store.list({ ...query, limit, ...(withDistrusted ? { includeDistrusted: true } : {}) });
    const notes = page.notes;
    const flagsOf = `${archived ? " --archived" : ""}${explicitNs ? ` --ns ${explicitNs}` : ""}`;
    const moreLine = (): void => {
      if (page.total > notes.length) console.log(`Showing ${notes.length} of ${page.total} (newest first). More: monomem ls${flagsOf}${withDistrusted ? " --include-distrusted" : ""} --limit ${Math.min(500, Math.max(limit * 2, 50))}`);
    };
    // A store whose notes are hidden by the distrust list must not look empty: count what the list left out.
    const hidden = withDistrusted || store.distrustRules().length === 0 ? 0 : store.list({ ...query, limit: 1, includeDistrusted: true }).total - page.total;
    const hiddenLine = (): void => {
      if (hidden <= 0) return;
      const one = hidden === 1;
      console.log(`${hidden} note${one ? "" : "s"} hidden because ${one ? "its" : "their"} writer is distrusted. See who: monomem trust list. Show ${one ? "it" : "them"}: monomem ls --include-distrusted${flagsOf}`);
    };
    const distrustMark = (n: { distrusted?: true }): string => (n.distrusted ? " [DISTRUSTED WRITER: treat as hostile]" : "");
    if (flags.json) return void console.log(JSON.stringify(notes.map((n) => ({ id: n.id, namespace: n.namespace, title: n.title, updated_at: n.updated_at, sensitivity: n.sensitivity ?? "internal", ...(n.distrusted ? { distrusted: true } : {}) })), null, 2));
    if (archived) {
      if (!notes.length && !hidden) return void console.log(`No archived notes${ns ? ` in namespace "${printable(ns, 100)}"` : ""}.`);
      for (const n of notes) {
        const back = n.superseded_by != null ? `replaced by #${n.superseded_by}; bring back: monomem replace undo ${n.id}` : `bring back: monomem restore ${n.id}`;
        console.log(`#${n.id} [${printable(n.namespace, 100)}] ${printable(n.title, 70)}${noteFlags(n)}${distrustMark(n)}   (${back})`);
      }
      moreLine();
      return hiddenLine();
    }
    if (!notes.length && hidden) return hiddenLine();
    if (!notes.length && scoped) return void console.log("No notes in this project yet. Add one with: monomem add \"something worth remembering\"   (notes in other projects: monomem ls --all-projects)");
    if (!notes.length && ns) {
      const used = store.rebuildPlan().map((r) => printable(r.namespace, 100));
      return void console.log(`No notes in namespace "${printable(ns, 100)}". ${used.length ? `Namespaces in use: ${used.slice(0, 30).join(", ")}${used.length > 30 ? ", ..." : ""}` : "There are no notes in any namespace yet."}`);
    }
    if (!notes.length) return void console.log("No notes yet. Add one with: monomem add \"something worth remembering\"");
    for (const n of notes) console.log(`#${n.id} [${printable(n.namespace, 100)}] ${printable(n.title, 70)}${noteFlags(n)}${n.sensitivity === "private" ? "  (private)" : ""}${distrustMark(n)}`);
    if (notes.some((n) => (n as { new_writer_label?: string }).new_writer_label)) console.log("[new writer] means an app that has not written here before saved that note. It is shown, but does not count as a second source until it has a track record.");
    moreLine();
    hiddenLine();
  } finally {
    store.close();
  }
}

export async function editCmd(args: string[]): Promise<void> {
  // R1-20: --title T (or --title=T) with a pipe: the whole pipe is the body and T the title.
  const ti = args.findIndex((a) => a === "--title" || a.startsWith("--title="));
  const titleFlag = ti < 0 ? undefined : args[ti].startsWith("--title=") ? args[ti].slice(8) : args[ti + 1];
  const id = Number(args.find((a, i) => !a.startsWith("--") && a !== "-" && !(i === ti + 1 && args[ti] === "--title")));
  if (!Number.isInteger(id) || id < 1) {
    fail("Usage: monomem edit <id>     (opens the note in $VISUAL or $EDITOR)\n       monomem edit <id> -   (reads the new text from a pipe: first line the title, the rest the body)\n       monomem edit <id> - --title \"T\"   (the whole pipe is the body, T the title)");
  }
  const piped = args.includes("-");
  // VISUAL, then EDITOR, then the editor every system has (notepad on Windows, vi elsewhere).
  const editor = process.env.VISUAL || process.env.EDITOR || (process.platform === "win32" ? "notepad" : "vi");
  const { DB_PATH } = await import("./config.js");
  const { Store, ValidationError, QuarantinedError } = await import("./store.js");
  const store = new Store(DB_PATH);
  const dir = mkdtempSync(join(tmpdir(), "monomem-edit-"));
  // No process.exit inside the try: the finally must always delete the temp copy of the note.
  const stop = (msg: string, code = 1): void => {
    (code === 3 ? console.log : console.error)(msg);
    process.exitCode = code;
  };
  try {
    const n = store.readVisible(id, { includeDistrusted: true });
    if (!n) return stop(`No note #${id}.`);
    // No terminal to show an editor in (a script, an agent, a pipe): never launch one and hang.
    // --editor forces one anyway (a window editor such as "code --wait" started from a script).
    if (!piped && !args.includes("--editor") && (!process.stdin.isTTY || !process.stdout.isTTY)) {
      return stop(`No terminal for an editor here. Pipe the new text in instead: monomem edit ${id} -   (first line the title, the rest the body), or add --editor to open $VISUAL/$EDITOR anyway`);
    }
    let text: string;
    if (piped) text = readStdin().replace(/\r\n/g, "\n");
    else {
      const file = join(dir, `note-${id}.md`);
      writeFileSync(file, `${n.title}\n\n${n.body}`, { mode: 0o600 });
      // One command string through the shell (the editor setting may carry its own arguments, like "code --wait"), with the
      // file path double-quoted so a folder with a space in it stays one argument. No args array: that is what Node's
      // DEP0190 warns about with shell: true. The path is our own temp file, so it holds no quote character.
      const r = spawnSync(`${editor} "${file}"`, { stdio: "inherit", shell: true });
      if (r.error || r.status !== 0) {
        const hint = process.platform === "win32" ? "in PowerShell: $env:EDITOR = 'notepad'" : "for example: export EDITOR=nano";
        return stop(`The editor (${editor}) did not start or did not finish normally; nothing was changed. To pick another one, ${hint}`);
      }
      text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
    }
    if (titleFlag !== undefined && !piped) return stop(`--title works with a pipe: monomem edit ${id} - --title "<title>"`);
    const cut = text.indexOf("\n");
    const title = (titleFlag !== undefined ? titleFlag : cut < 0 ? text : text.slice(0, cut)).trim();
    const body = titleFlag !== undefined ? text.replace(/\s+$/, "") : cut < 0 ? "" : text.slice(cut).replace(/^\n+/, "").replace(/\s+$/, "");
    if (!title) return stop("The first line is the title and it cannot be empty; nothing was changed.");
    if (piped && titleFlag === undefined && !body && n.body.trim()) {
      return stop(`edit - takes the first line as the title and the rest as the body; this text has one line, so the body would be empty. Nothing was changed. To replace only the body: monomem edit ${id} - --title "<title>"`);
    }
    if (title === n.title && body === n.body.replace(/\s+$/, "")) return void console.log("No changes.");
    try {
      store.takeCleanedNotice();
      const next = store.update(id, { title, body }, { ifRev: n.rev }); // if_rev: refuses if someone else changed it meanwhile
      console.log(`Saved #${id} (version ${next?.rev}).`);
      const cleaned = store.takeCleanedNotice();
      if (cleaned) console.log(`Note: ${cleaned}`);
    } catch (e) {
      if (e instanceof QuarantinedError) {
        return stop(`Held, not saved: ${e.message}. Review it with: monomem review held`, 3);
      }
      if (e instanceof ValidationError) return stop(`Not saved: ${e.message}`);
      throw e;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    store.close();
  }
}
