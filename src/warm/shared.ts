// Opt-in warm daemon (docs/warm-daemon.md): what the launcher and the daemon agree on. Nothing here walks the whole
// environment: both lists below are fixed names.
import { createHash } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR, PACKAGE_VERSION } from "../config.js";

type Env = Record<string, string | undefined>;

/** {port, token, pid}, written by the daemon, mode 0600, in the data folder. The token is the only way in. */
export const WARM_FILE = join(DATA_DIR, "warm.json");
export const HELLO_MAX_BYTES = 8192;

/**
 * Settings that are decided once per PROCESS (tool list, confirm mode, audit/db/key paths...). A daemon serves launchers whose
 * values for these match its own; a launcher that differs is refused and serves itself, so a setting is never silently ignored.
 * Per-connection values (folder, MONOMEM_CLIENT, MONOMEM_STDIO_MAX_SENSITIVITY) are NOT here: the launcher sends those.
 */
const PROCESS_WIDE = [
  "MONOMEM_HOME", "ONEMEMORY_HOME", "MONOMEM_DB_PATH", "MONOMEM_AUDIT_LOG", "MONOMEM_KEY_FILE", "MONOMEM_ATTEST_KEY_FILE", "MONOMEM_TRUSTED_ATTESTERS",
  "MONOMEM_TOOLS", "MONOMEM_MODE", "MONOMEM_STDIO_ADMIN_TOOLS", "MONOMEM_REPLACE_CONFIRM", "MONOMEM_LINT", "MONOMEM_TIMEZONE", "MONOMEM_SPACE",
  "MONOMEM_SPACES", "MONOMEM_AUTO_SCOPE", "MONOMEM_BODY_INDEX", "MONOMEM_FLOOD_WRITES_PER_HOUR", "MONOMEM_TOKENS", "MONOMEM_TOKEN",
] as const;
/** What the daemon is started with, besides PROCESS_WIDE. */
const SYSTEM = ["PATH", "Path", "SystemRoot", "windir", "ComSpec", "PATHEXT", "TEMP", "TMP", "TMPDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "LANG", "MONOMEM_WARM_IDLE_MS", "MONOMEM_LEAVES_LOG"] as const;

const pick = (src: Env, names: readonly string[]): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const k of names) if (src[k] !== undefined) out[k] = src[k] as string;
  return out;
};

/** Same value on both sides = same process-wide behaviour. Includes the package version, so an old daemon never serves a new launcher. */
export const fingerprint = (src: Env): string => createHash("sha256").update(JSON.stringify([PACKAGE_VERSION, DATA_DIR, pick(src, PROCESS_WIDE)])).digest("hex");

/** The daemon's whole starting environment: a small fixed object. */
export const daemonEnv = (src: Env): Record<string, string> => pick(src, [...SYSTEM, ...PROCESS_WIDE]);
