import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { type DB, openExisting } from "./db.js";

const NIGHTLY = /^nightly-\d{4}-\d\d-\d\d\.db$/;
const BEFORE_DEPLOY = /^before-[\w-]+\.db$/;
const PARTIAL = /^(?:nightly|before)-.*\.db\.(?:[0-9a-f]+\.)?partial(?:-wal|-shm|-journal)?$/;
/** A backup being made is written to all the time, so one untouched for this long was cut off. */
const ABANDONED_MS = 60 * 60 * 1000;

/**
 * A copy of the whole database as one file, checked before it takes its name. The app may go on saving meanwhile.
 * Without a `name` it is the day's, and the oldest of each kind past `keep` are removed.
 */
export async function backUp(path: string, folder: string, { name, keep = 14, today = new Date() }: { name?: string; keep?: number; today?: Date } = {}): Promise<string> {
  const file = `${name ?? `nightly-${today.toISOString().slice(0, 10)}`}.db`;
  if (!NIGHTLY.test(file) && !BEFORE_DEPLOY.test(file)) throw new Error(`'${name}' can't name a backup: use before-<release>.`);
  if (!Number.isInteger(keep) || keep < 1) throw new Error("Keep at least one backup.");
  mkdirSync(folder, { recursive: true });
  const target = join(folder, file);
  // A name of its own, so that another backup made at the same time isn't written over or removed.
  const partial = `${target}.${randomBytes(6).toString("hex")}.partial`;
  // Any left by a backup that was cut off would add up: each is a whole database.
  for (const f of readdirSync(folder).filter((f) => PARTIAL.test(f))) {
    const written = statSync(join(folder, f), { throwIfNoEntry: false })?.mtimeMs;
    if (written !== undefined && Date.now() - written > ABANDONED_MS) rmSync(join(folder, f), { force: true });
  }
  try {
    const db = openExisting(path);
    try {
      await db.backup(partial);
    } finally {
      db.close();
    }
    const copy = new Database(partial, { fileMustExist: true });
    try {
      copy.pragma("journal_mode = DELETE"); // so that the backup is this one file
      checkIntegrity(copy);
    } finally {
      copy.close();
    }
    renameSync(partial, target);
  } finally {
    for (const end of ["", "-wal", "-shm", "-journal"]) rmSync(partial + end, { force: true });
  }

  for (const kind of [NIGHTLY, BEFORE_DEPLOY]) {
    const old = readdirSync(folder).filter((f) => kind.test(f)).sort().slice(0, -keep);
    // Never this one: its name has the time of the computer a deploy came from, whose clock may be behind.
    for (const f of old) if (f !== file) rmSync(join(folder, f), { force: true });
  }
  return target;
}

/** Throws unless the file is whole, and every version belongs to a piece. */
export function checkIntegrity(db: DB): void {
  const found = db.pragma("integrity_check", { simple: true });
  if (found !== "ok") throw new Error(`The database is damaged: ${String(found)}`);
  if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("The database is damaged: it has versions that belong to no piece.");
}
