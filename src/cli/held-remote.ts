// `monomem review held ... --server <url>`: the same commands against a Monomem server on another machine, without SSH,
// through the REST routes an admin key already has (GET /quarantine, GET /quarantine/:id, GET /quarantine/:id/context,
// POST /quarantine/:id/approve | keep-history | reject). The output is what the local command prints (held-view.ts).
//
// The key: MONOMEM_ADMIN_TOKEN only, never a command-line option (it would land in shell history), and it goes to that one
// server: https://, or plain http:// only for localhost / 127.0.0.1 / ::1. A redirect is refused, not followed, so the key
// is never sent to an address you did not type. Nothing here prints the key: a key that is not plain printable ASCII is
// refused before any request (it could not be sent, and the error that says so would quote it), and no error text from the
// request machinery is printed, only a short error code.
// Everything the server sends is printed as data (held-view.ts). An older server, without the routes this command uses,
// is named as such instead of answering "no held write".
// approve and keep-history keep the local gate: a person at a terminal types yes.

import { requireOperator } from "../operator-gate.js";
import { printable } from "../security.js";
import { approvedLine, keepHistoryRefusal, keptLine, printHeldList, printHeldShow, rejectedLine, LIST_PREVIEW, type HeldContextView, type HeldView } from "./held-view.js";

/** The environment variable that holds the admin key for --server (the repo's MONOMEM_<PURPOSE>_TOKEN naming, like MONOMEM_HOOK_TOKEN). */
export const ADMIN_TOKEN_ENV = "MONOMEM_ADMIN_TOKEN";
/** One request waits at most this long. */
export const SERVER_TIMEOUT_MS = 30_000;

/** Why `key` cannot be an admin key, or "" when it can: plain printable ASCII only, no space (never says what the key is). */
export function adminKeyProblem(key: string): string {
  return /^[\x21-\x7e]+$/.test(key) ? "" : `${ADMIN_TOKEN_ENV} holds a character an admin key cannot have (a space, a line break, another control character, or a letter outside plain ASCII). Nothing was sent. Set it again with only the key.`;
}

/** The answer of an older Monomem (before --server) to a route it does not have. */
const NO_SUCH_ROUTE = "no such route";

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * The base address requests go to, or why `raw` is refused: not a full address, a user name or password in it (the key comes
 * from the environment), a query or #fragment, a scheme other than https, or plain http to anything but this computer.
 */
export function serverBase(raw: string): { base: string } | { error: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { error: "--server needs a full address, such as https://memory.example.net" };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return { error: "--server must start with https:// (or http:// for localhost, 127.0.0.1 or ::1)" };
  if (u.username || u.password) return { error: `--server must not hold a user name or password: the key is read from ${ADMIN_TOKEN_ENV}` };
  if (u.search || u.hash) return { error: "--server must not hold a ? query or a # part: give the server's address only" };
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (u.protocol === "http:" && !LOOPBACK.has(host)) {
    return { error: `refusing plain http:// to ${u.host}: the admin key would cross the network unencrypted. Use https://, or http:// only for localhost, 127.0.0.1 or ::1.` };
  }
  return { base: `${u.origin}${u.pathname.replace(/\/+$/, "")}` };
}

/** A failed request, with the words to print. `status` 0: no answer at all. `said`: the server's own error text. */
export class ServerError extends Error {
  constructor(readonly status: number, message: string, readonly said = "") {
    super(message);
  }
}

/** The JSON routes of one server, with its admin key. */
export class HeldServer {
  constructor(
    readonly base: string,
    private readonly key: string,
    private readonly timeoutMs = SERVER_TIMEOUT_MS
  ) {}

  /** The parsed JSON answer of a 2xx; any other answer or no answer throws ServerError. */
  async call(method: "GET" | "POST", path: string, body?: unknown): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        method,
        headers: { Authorization: `Bearer ${this.key}`, Accept: "application/json", ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // Only a short error code is printed (ECONNREFUSED, CERT_HAS_EXPIRED ...): the error text of a request that could not be
      // built can quote its headers, the key among them.
      const err = e as Error & { cause?: { code?: unknown } };
      if (err.name === "TimeoutError" || err.name === "AbortError") throw new ServerError(0, `${this.base} did not answer within ${Math.round(this.timeoutMs / 1000)} seconds`);
      const code = typeof err.cause?.code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(err.cause.code) ? err.cause.code : "";
      throw new ServerError(0, `could not reach ${this.base}${code ? ` (${code})` : ""}`);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw new ServerError(res.status, `${this.base} answered with a redirect; it was not followed, so the key went nowhere else. Give the final address in --server.`);
    }
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
    } catch {
      /* not JSON: said below by status */
    }
    if (res.ok) return json;
    // The server's own words, as data: no terminal control code from an answer reaches the screen.
    const said = typeof json.error === "string" ? printable(json.error, 400) : `HTTP ${res.status}`;
    if (res.status === 401) throw new ServerError(401, `the server did not accept the key in ${ADMIN_TOKEN_ENV}`);
    throw new ServerError(res.status, said, typeof json.error === "string" ? json.error : "");
  }

  /** The held write, or null when the server has none with this id (or none this key may see). An older server: OldServer. */
  async held(id: number): Promise<HeldView | null> {
    try {
      const q = (await this.call("GET", `/quarantine/${id}`)).quarantine;
      return q && typeof q === "object" ? (q as HeldView) : null;
    } catch (e) {
      if (e instanceof ServerError && e.status === 404) return notFound(e, id);
      throw e;
    }
  }

  async context(id: number): Promise<(HeldContextView & { diff?: string[]; note?: string }) | null> {
    try {
      return (await this.call("GET", `/quarantine/${id}/context`)) as unknown as HeldContextView & { diff?: string[]; note?: string };
    } catch (e) {
      if (e instanceof ServerError && e.status === 404) return notFound(e, id);
      throw e;
    }
  }

  /** The title a decided note shows: the held write's own, or (an edit that leaves the title alone) the note's. */
  async titleFor(q: HeldView): Promise<string> {
    if (q.title !== null) return q.title;
    if (q.target_id === null) return "";
    try {
      const n = (await this.call("GET", `/notes/${q.target_id}?include_distrusted=1`)).note as { title?: unknown } | undefined;
      return typeof n?.title === "string" ? n.title : "(title not shown)";
    } catch {
      return "(title not shown)";
    }
  }
}

const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

/** A 404: no such held write (null), or (throws) a server that does not have the route at all. */
function notFound(e: ServerError, id: number): null {
  if (e.said !== NO_SUCH_ROUTE) return null;
  throw new ServerError(
    404,
    `held write #${id} could not be read: the server does not have the route this command uses (GET /quarantine/<id>), so it probably runs an older Monomem than this command. Nothing was changed. Update Monomem on that server, or decide it in its dashboard.`
  );
}

/** Ask the person to type yes, as the local command does. Not a terminal: refused before anything is asked of the server. */
async function gate(what: string): Promise<void> {
  if (!(process.stdin.isTTY && process.stdout.isTTY)) await requireOperator(what); // prints the refusal and exits
}

/** `review held <action> [id] --server <url>`; the arguments were already checked by quarantineCmd. */
export async function remoteHeldCmd(rawServer: string, action: string, id: number, o: { by?: number; reason?: string }): Promise<void> {
  const where = serverBase(rawServer);
  if ("error" in where) return fail(`Error: ${where.error}`);
  const key = (process.env[ADMIN_TOKEN_ENV] ?? "").trim();
  if (!key) {
    return fail(
      `Error: set ${ADMIN_TOKEN_ENV} to an admin key of that server first (its main key, or one made there with: monomem keys add <name> --admin). ` +
        "It is read from the environment only, so it stays out of your shell history."
    );
  }
  const bad = adminKeyProblem(key);
  if (bad) return fail(`Error: ${bad}`);
  const server = new HeldServer(where.base, key);
  try {
    if (action === "list") {
      const r = await server.call("GET", `/quarantine?limit=500&preview=${LIST_PREVIEW}`);
      if (!Array.isArray(r.quarantine)) return fail("Error: the server's answer has no list of held writes (is this a Monomem server?)");
      printHeldList((r.quarantine as unknown[]).filter((q): q is HeldView => !!q && typeof q === "object"), where.base);
      return;
    }
    if (action === "show") {
      const q = await server.held(id);
      const ctx = q ? await server.context(id) : null;
      if (!q || !ctx) return fail(`No held write with id ${id}`);
      printHeldShow(q, ctx, Array.isArray(ctx.diff) ? ctx.diff : [], typeof ctx.note === "string" ? ctx.note : "", where.base);
      return;
    }
    if (action === "reject") {
      try {
        const r = await server.call("POST", `/quarantine/${id}/reject`, o.reason !== undefined ? { reason: o.reason } : undefined);
        console.log(rejectedLine(id, { reason: typeof r.reason === "string" ? r.reason : "", cut: r.reason_cut === true }));
        // A server that keeps reasons answers with the one it saved; an older one rejects and drops it without a word.
        if (o.reason !== undefined && o.reason.trim() !== "" && typeof r.reason !== "string") {
          console.error("Warning: the server did not confirm the reason, so it was probably not kept: the server may run an older Monomem than this command. The write was rejected.");
        }
      } catch (e) {
        if (e instanceof ServerError && e.status === 404) return fail(`No held write with id ${id}`);
        throw e;
      }
      return;
    }
    if (action === "keep-history") {
      const what = `review held keep-history ${id}`;
      await gate(what);
      const q = await server.held(id);
      const ctx = q ? await server.context(id) : null;
      // The title is read now: once kept as history the note is archived and no longer listed.
      const title = q ? await server.titleFor(q) : "";
      await requireOperator(what, () => {
        const why = keepHistoryRefusal(id, q ? ctx : null, o.by);
        if (why) fail(`Error: ${why}`);
      });
      const r = await server.call("POST", `/quarantine/${id}/keep-history`, o.by !== undefined ? { by: o.by } : undefined);
      console.log(keptLine(id, Number(r.note_id), title, Number(r.superseded_by)));
      return;
    }
    // approve
    const what = `review held approve ${id}`;
    await gate(what);
    const q = await server.held(id);
    await requireOperator(what, () => {
      if (!q) fail(`no held write with id ${id}`);
    });
    const r = await server.call("POST", `/quarantine/${id}/approve`);
    console.log(approvedLine(id, Number(r.note_id), await server.titleFor(q!)));
  } catch (e) {
    if (e instanceof ServerError) return fail(`Error: ${e.message}`);
    throw e;
  }
}
