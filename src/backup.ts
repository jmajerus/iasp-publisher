import { mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { type DB, openExisting } from "./db.js";

const NIGHTLY = /^nightly-\d{4}-\d\d-\d\d\.db$/;
const BEFORE_DEPLOY = /^before-[\w-]+\.db$/;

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
  const partial = `${target}.partial`;
  // Any left by a backup that was cut off would add up: each is a whole database.
  const clear = () => {
    for (const f of readdirSync(folder)) if (/^(?:nightly|before)-.*\.db\.partial(?:-wal|-shm|-journal)?$/.test(f)) rmSync(join(folder, f), { force: true });
  };
  clear();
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
    clear();
  }

  for (const kind of [NIGHTLY, BEFORE_DEPLOY]) {
    for (const old of readdirSync(folder).filter((f) => kind.test(f)).sort().slice(0, -keep)) rmSync(join(folder, old));
  }
  return target;
}

/** Throws unless the file is whole, and every version belongs to a piece. */
export function checkIntegrity(db: DB): void {
  const found = db.pragma("integrity_check", { simple: true });
  if (found !== "ok") throw new Error(`The database is damaged: ${String(found)}`);
  if ((db.pragma("foreign_key_check") as unknown[]).length) throw new Error("The database is damaged: it has versions that belong to no piece.");
}
