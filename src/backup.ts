// `monomem backup`: a consistent hot copy of the store.
//
// VACUUM INTO writes a complete, defragmented database file from one read
// snapshot, so it is safe while the server is running and writing (no
// -wal/-shm juggling, no torn copy). If at-rest encryption is on, the
// notes' bodies are ciphertext and the key file (.key) is what opens them.
// The key is NOT copied into the backup folder unless --include-key is given:
// a backup and its key in one place defeats the encryption, and a backup
// without its key is unreadable, so the person is told where the key is and
// that it needs its own safe copy.
import { chmodSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store } from "./store.js";
import { keyPath, readKeyFile } from "./crypto.js";
import { sealedRowsExist } from "./store/write-lock.js";
import { attestKeyPath, copyKeyFileExclusive, peekSigningKey } from "./attest.js";
import { copyInWorker, verifyCopy } from "./backup-worker.js";

export interface BackupResult {
  dir: string;
  db: string;
  bytes: number;
  notes: number;
  key: string | null;
  /** Where the live encryption key is, when there is one and it was not copied (the person must keep a copy elsewhere). */
  keyLeftOut: string | null;
  /** Where the key should be, when the copy holds sealed notes and there was no key file (the backup cannot be read without it). */
  keyMissing: string | null;
  /** True when the command-task approval key was copied into the backup (--include-approval-key). */
  approvalKey: boolean;
  /** Path of the copied attestation signing key (--include-attest-key), or null. */
  attestKey: string | null;
  /** True when the database has an attestation key that was NOT copied (a restore gets a new identity). */
  attestKeyLeftOut: boolean;
}

type BackupOpts = { includeApprovalKey?: boolean; includeAttestKey?: boolean; includeKey?: boolean };

/** The output folder, the final state.db path and a temporary name of our own for the copy in progress. */
function beginBackup(outDir: string): { dir: string; db: string; part: string; dropPart: () => void } {
  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = join(dir, "state.db");
  if (existsSync(db)) throw new Error(`${db} already exists; choose another --out directory (backups never overwrite)`);
  // Written under a temporary name and renamed only when complete and verified, so a failed or killed copy
  // never leaves a corrupt state.db behind (which a retry would then refuse as "already exists").
  // A name of our own (pid plus random, as preMigrationBackup does), so two backups into one folder never share or delete
  // each other's copy in progress; only this run's partial is ever removed.
  const part = `${db}.${process.pid}${randomBytes(3).toString("hex")}.partial`;
  const dropPart = (): void => {
    for (const f of [part, `${part}-journal`, `${part}-wal`, `${part}-shm`]) {
      try {
        unlinkSync(f);
      } catch {
        /* not there */
      }
    }
  };
  return { dir, db, part, dropPart };
}

/** The verified copy becomes state.db (never over one that appeared meanwhile). */
function landCopy(b: { db: string; part: string }): void {
  try {
    chmodSync(b.part, 0o600);
  } catch {
    /* windows */
  }
  if (existsSync(b.db)) throw Object.assign(new Error(`${b.db} appeared while the backup ran; choose another --out directory (backups never overwrite)`), { code: "EBACKUP_EXISTS" });
  renameSync(b.part, b.db);
}

export function backupStore(store: Store, dbPath: string, outDir: string, opts: BackupOpts = {}): BackupResult {
  const b = beginBackup(outDir);
  let notes = 0;
  try {
    store.backupTo(b.part);
    notes = verifyCopy(DatabaseSync, b.part, Boolean(opts.includeApprovalKey));
    landCopy(b);
  } catch (e) {
    b.dropPart();
    throw e;
  }
  return finishBackup(b, dbPath, notes, opts);
}

/**
 * backupStore with the copy made on a worker thread from its own connection to `dbPath` (the server's daily backup), so the
 * caller's thread keeps serving during the copy. Same folder, same checks, same result.
 */
export async function backupStoreOffThread(dbPath: string, outDir: string, opts: BackupOpts = {}): Promise<BackupResult> {
  const b = beginBackup(outDir);
  let notes = 0;
  try {
    notes = await copyInWorker(dbPath, b.part, Boolean(opts.includeApprovalKey));
    landCopy(b);
  } catch (e) {
    b.dropPart();
    throw e;
  }
  return finishBackup(b, dbPath, notes, opts);
}

/** Whether the copy at `db` holds sealed note bodies (read-only look, the store's own check; false when it cannot be opened). */
function copyIsSealed(db: string): boolean {
  try {
    const c = new DatabaseSync(db, { readOnly: true });
    try {
      return sealedRowsExist(c);
    } finally {
      c.close();
    }
  } catch {
    return false;
  }
}

/** Keys (copied only on request), README.txt and the .last-backup stamp. */
function finishBackup(b: { dir: string; db: string; dropPart: () => void }, dbPath: string, notes: number, opts: BackupOpts): BackupResult {
  const { dir, db, dropPart } = b;
  dropPart();
  let key: string | null = null;
  const kp = keyPath(dirname(dbPath));
  // A key file that is there but cannot be read is never "encryption was off". With --include-key the backup fails and
  // its copy is removed (the same folder can be used again); without, the key is left out as always.
  let keyThere = true;
  try {
    const bytes = readKeyFile(kp);
    keyThere = bytes !== null;
    if (bytes && opts.includeKey) {
      writeFileSync(join(dir, ".key"), bytes, { mode: 0o600, flag: "wx" }); // never over a file there
      key = join(dir, ".key");
    }
  } catch (e) {
    if (opts.includeKey) {
      unlinkSync(db);
      throw new Error(`No backup was made: --include-key was given, but the key could not be copied. ${(e as Error).message}`);
    }
  }
  const keyLeftOut = keyThere && !key ? kp : null;
  // No key file, yet sealed notes in the copy: say so, never "encryption was off".
  const keyMissing = keyThere ? null : copyIsSealed(db) ? kp : null;
  // The attestation signing key is the server's signing identity. A database restored without it
  // keeps its server_id but mints a NEW key: peers that trusted the old key reject its exports, and
  // this server can no longer recognise its own earlier signed exports. Copy it on request only.
  let attestKey: string | null = null;
  const hasAttestKey = peekSigningKey(dirname(dbPath)) !== null;
  if (hasAttestKey && opts.includeAttestKey) {
    attestKey = join(dir, ".attest-key");
    copyKeyFileExclusive(attestKeyPath(dirname(dbPath)), attestKey);
  }
  writeFileSync(
    join(dir, "README.txt"),
    [
      "Monomem backup",
      `made: ${new Date().toISOString()}`,
      "",
      "state.db  a complete copy of the database (restore: stop the server with monomem stop, put it at <data dir>/state.db,",
      "          delete any state.db-wal / state.db-shm beside it, start the server).",
      key
        ? ".key      the at-rest encryption key (copied because --include-key was given). Without it the encrypted note bodies\n" +
          "          are unreadable; WITH it next to the database, anyone who gets this folder can read everything. Move it\n" +
          "          somewhere else (a password manager, a separate drive) and keep a second copy."
        : keyLeftOut
          ? "The notes are encrypted and the key is NOT in this folder (on purpose). Without the key this backup cannot be read.\n" +
            "          The live key is at " + keyLeftOut + " : keep a copy of it somewhere else (a password manager, a separate drive).\n" +
            "          (monomem backup --include-key copies it here, but then this folder alone opens everything.)"
          : keyMissing
            ? "The notes are encrypted, but there was NO key file at " + keyMissing + " when this backup was made. Without the key\n" +
              "          this backup cannot be read: find the key (another computer, an older backup) and keep it with this one."
            : "(no .key: at-rest encryption was off)",
      opts.includeApprovalKey
        ? "approval key INCLUDED (--include-approval-key): whoever holds this folder AND can write to a live store can mint\ncommand-task approvals. Guard it like the .key."
        : "approval key NOT included: command-task approvals in a restored copy read as stale (fail closed); an admin\nre-approves the tasks that are still queued.",
      attestKey
        ? ".attest-key INCLUDED (--include-attest-key): the server's signing identity. Guard it like the .key; two live servers must\nnever share it. Restore it beside state.db to keep the same signing identity."
        : hasAttestKey
          ? "attestation key NOT included (--include-attest-key copies it): a restored copy keeps its server_id but creates a NEW signing\nkey on first use, so peers that trusted the old key must be given the new one (`monomem trust identity`)."
          : "(no attestation key yet: none was ever created)",
      "",
    ].join("\n"),
    { mode: 0o600 }
  );
  try {
    writeFileSync(join(dirname(dbPath), ".last-backup"), new Date().toISOString() + "\n", { mode: 0o600 }); // lets `monomem check` know how old the last backup is
  } catch {
    /* best effort */
  }
  return {
    dir,
    db,
    bytes: statSync(db).size,
    notes,
    key,
    keyLeftOut,
    keyMissing,
    approvalKey: Boolean(opts.includeApprovalKey),
    attestKey,
    attestKeyLeftOut: hasAttestKey && !attestKey,
  };
}
