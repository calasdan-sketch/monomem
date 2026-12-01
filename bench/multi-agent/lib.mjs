import { mkdirSync, rmSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
/** Temp stores live next to the repo checkout (bench-ma/home-ma-*), never in a real data folder. */
export const HOME_BASE = resolve(HERE, "..", "..", "..", "home-ma");

export function pct(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}
export const r1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
export const dist = (arr) => ({ n: arr.length, p50: r1(pct(arr, 50)), p95: r1(pct(arr, 95)), max: r1(arr.length ? Math.max(...arr) : null) });

let seq = 0;
/** A fresh empty store folder for one scenario run. */
export function mkHome(label) {
  const d = join(HOME_BASE, `${Date.now().toString(36)}-${++seq}-${label}`);
  mkdirSync(d, { recursive: true });
  return d;
}
export function cleanHomes() {
  if (!HOME_BASE.endsWith("home-ma")) throw new Error("refusing to clean " + HOME_BASE);
  rmSync(HOME_BASE, { recursive: true, force: true });
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Open n sessions on one store, each a distinct app name (so per-app write budgets are not shared). */
export async function openMany(adapter, home, n, prefix = "agent") {
  return Promise.all(Array.from({ length: n }, (_, i) => adapter.open({ home, client: `${prefix}-${i}` })));
}
export async function closeAll(sessions) { await Promise.all(sessions.map((s) => s.close().catch(() => {}))); }
