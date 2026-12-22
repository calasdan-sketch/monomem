// The dashboard's own small settings file, <data dir>/ui-settings.json: what the Welcome screen asked and the person chose.
// Nothing here is a secret. Unknown keys are dropped and every value is checked on read, so a hand-edited file cannot
// switch anything on by accident.
//   welcome_done      the Welcome screen was finished (the dashboard opens on Notes after that)
//   prompt_recall     "on" | "off": notes added at each prompt (prompt/switches.ts; MONOMEM_PROMPT_RECALL wins when set)
//   daily_backups     "on" | "off": automatic daily copies (backup-schedule.ts; MONOMEM_AUTO_BACKUP wins when set)
//   plain_copy        "on" | "off": a readable copy of the notes as Markdown files, once a day (plain-copy.ts; MONOMEM_PLAIN_COPY
//                     wins when set). Default off: plain files can be read by anything that can read the folder.
//   plain_copy_max    "public" | "internal" | "private": no note labelled above it goes into that copy. Default internal.
//   plain_copy_encrypted  true: a person agreed at a terminal to plain files although the notes are encrypted.
//   claude_refresh     "on" | "off": bring in Claude Code's changed memory files while the server runs (claude-refresh.ts;
//                     MONOMEM_CLAUDE_REFRESH wins when set). Default off.
//   declined_apps     app ids the person answered "Not this one" for (never offered again unless they ask)
// Also <data dir>/backup-status.json: the last automatic or manual backup ({ ok, at, dir?, error? }); a failed one counts
// toward "Needs you". And <data dir>/plain-copy-status.json, the same for the daily readable copy.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.js";
import { uiSwitch } from "../prompt/switches.js";
import { isSensitivity, type Sensitivity } from "../sensitivity.js";

export type OnOff = "on" | "off";
export interface UiSettings {
  welcome_done: boolean;
  prompt_recall: OnOff;
  daily_backups: OnOff;
  claude_refresh: OnOff;
  plain_copy: OnOff;
  plain_copy_max: Sensitivity;
  plain_copy_encrypted: boolean;
  declined_apps: string[];
}
export const UI_DEFAULTS: UiSettings = { welcome_done: false, prompt_recall: "off", daily_backups: "on", claude_refresh: "off", plain_copy: "off", plain_copy_max: "internal", plain_copy_encrypted: false, declined_apps: [] };

const settingsFile = (dir: string): string => join(dir, "ui-settings.json");
const statusFile = (dir: string): string => join(dir, "backup-status.json");
const onOff = (v: unknown, d: OnOff): OnOff => (v === "on" || v === "off" ? v : d);

function readJson(file: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
function writeJson(dir: string, file: string, value: unknown): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file); // whole-file swap: a reader never sees half a file
}

export function readUiSettings(dir: string = DATA_DIR): UiSettings {
  const raw = readJson(settingsFile(dir));
  const declined = Array.isArray(raw.declined_apps) ? raw.declined_apps.filter((x): x is string => typeof x === "string" && /^[a-z-]{1,40}$/.test(x)) : [];
  return {
    welcome_done: raw.welcome_done === true,
    prompt_recall: onOff(raw.prompt_recall, UI_DEFAULTS.prompt_recall),
    daily_backups: onOff(raw.daily_backups, UI_DEFAULTS.daily_backups),
    claude_refresh: onOff(raw.claude_refresh, UI_DEFAULTS.claude_refresh),
    plain_copy: onOff(raw.plain_copy, UI_DEFAULTS.plain_copy),
    plain_copy_max: isSensitivity(raw.plain_copy_max) ? raw.plain_copy_max : raw.plain_copy_max === undefined ? UI_DEFAULTS.plain_copy_max : "public", // a damaged value: the strictest
    plain_copy_encrypted: raw.plain_copy_encrypted === true,
    declined_apps: [...new Set(declined)].slice(0, 50),
  };
}

/** Checks a partial update from the page; returns the new settings, or throws with a plain message. */
export function updateUiSettings(patch: Record<string, unknown>, dir: string = DATA_DIR): UiSettings {
  const cur = readUiSettings(dir);
  const next: UiSettings = { ...cur, declined_apps: [...cur.declined_apps] };
  for (const [k, v] of Object.entries(patch)) {
    if (k === "welcome_done" && typeof v === "boolean") next.welcome_done = v;
    else if ((k === "prompt_recall" || k === "daily_backups" || k === "claude_refresh" || k === "plain_copy") && (v === "on" || v === "off")) next[k] = v;
    else if (k === "plain_copy_max" && isSensitivity(v)) next.plain_copy_max = v;
    else if (k === "plain_copy_encrypted" && typeof v === "boolean") next.plain_copy_encrypted = v;
    else if (k === "declined_apps" && Array.isArray(v) && v.every((x) => typeof x === "string" && /^[a-z-]{1,40}$/.test(x))) next.declined_apps = [...new Set(v as string[])].slice(0, 50);
    else throw new Error(`Unknown setting or value: ${k.slice(0, 40)}`);
  }
  // Off forgets what was agreed for it: a raised label limit and the yes to plain files of encrypted notes are asked again.
  if (patch.plain_copy === "off") Object.assign(next, { plain_copy_max: next.plain_copy_max === "private" ? UI_DEFAULTS.plain_copy_max : next.plain_copy_max, plain_copy_encrypted: false });
  writeJson(dir, settingsFile(dir), next);
  return next;
}

/** A switch as the hooks and the backup timer read it: the saved value, else its default (prompt_recall off, daily_backups on). */
export function uiSettingOn(key: "prompt_recall" | "daily_backups" | "claude_refresh" | "plain_copy", dir: string = DATA_DIR): boolean {
  return (uiSwitch(dir, key) ?? UI_DEFAULTS[key]) === "on"; // the same reader the hooks use (prompt/switches.ts)
}

export interface BackupStatus {
  ok: boolean;
  at: string;
  dir?: string;
  error?: string;
}
export function readBackupStatus(dir: string = DATA_DIR): BackupStatus | null {
  if (!existsSync(statusFile(dir))) return null;
  const raw = readJson(statusFile(dir));
  if (typeof raw.ok !== "boolean" || typeof raw.at !== "string") return null;
  return { ok: raw.ok, at: raw.at, ...(typeof raw.dir === "string" ? { dir: raw.dir } : {}), ...(typeof raw.error === "string" ? { error: raw.error.slice(0, 300) } : {}) };
}
/** Whoever makes a backup (the Settings button, the daily one) records how it went here. */
export function writeBackupStatus(s: BackupStatus, dir: string = DATA_DIR): void {
  writeJson(dir, statusFile(dir), s);
}

/** How the last daily plain copy went (plain-copy.ts), in <data dir>/plain-copy-status.json. Counts only: never a title or note text. */
export interface PlainCopyStatus {
  ok: boolean;
  at: string;
  notes?: number;
  /** Notes left out on purpose, by reason. */
  left_out?: Record<string, number>;
  /** Files moved to .kept/ instead of being overwritten or deleted: changed by hand, or of a note this database never had. */
  moved?: number;
  /** Notes that could not be read or written this time (their older files stay). */
  problems?: number;
  error?: string;
  /** The label limit this copy was made with. */
  max?: Sensitivity;
  /** After a failure: when the last complete copy was made. */
  last_ok?: string;
}
const plainStatusFile = (dir: string): string => join(dir, "plain-copy-status.json");
const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined);
export function readPlainCopyStatus(dir: string): PlainCopyStatus | null {
  const raw = readJson(plainStatusFile(dir));
  if (typeof raw.ok !== "boolean" || typeof raw.at !== "string" || !Number.isFinite(Date.parse(raw.at))) return null;
  const out: PlainCopyStatus = { ok: raw.ok, at: raw.at };
  for (const k of ["notes", "moved", "problems"] as const) if (count(raw[k]) !== undefined) out[k] = count(raw[k]);
  if (raw.left_out && typeof raw.left_out === "object") {
    out.left_out = Object.fromEntries(Object.entries(raw.left_out).filter(([k, v]) => /^[a-z_]{1,20}$/.test(k) && count(v) !== undefined)) as Record<string, number>;
  }
  if (typeof raw.error === "string") out.error = raw.error.slice(0, 300);
  if (isSensitivity(raw.max)) out.max = raw.max;
  if (typeof raw.last_ok === "string" && Number.isFinite(Date.parse(raw.last_ok))) out.last_ok = raw.last_ok;
  return out;
}
export function writePlainCopyStatus(s: PlainCopyStatus, dir: string): void {
  writeJson(dir, plainStatusFile(dir), s);
}
