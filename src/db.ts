import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type DB = Database.Database;

/**
 * Each entry takes the database from the schema before it to the next. `PRAGMA user_version` counts those applied, so an
 * entry that has been released is never edited: add another.
 */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE pieces (
    name TEXT PRIMARY KEY,
    created_at TEXT NOT NULL
  ) STRICT, WITHOUT ROWID;

  CREATE TABLE versions (
    piece TEXT NOT NULL REFERENCES pieces (name),
    number INTEGER NOT NULL CHECK (number > 0),
    version TEXT NOT NULL,
    base TEXT,
    source TEXT NOT NULL,
    saved_by TEXT NOT NULL,
    saver_kind TEXT NOT NULL CHECK (saver_kind IN ('person', 'agent')),
    saved_at TEXT NOT NULL,
    PRIMARY KEY (piece, number),
    UNIQUE (piece, version)
  ) STRICT;

  -- Earlier versions are kept as they were, whatever the code does.
  CREATE TRIGGER versions_never_change BEFORE UPDATE ON versions
    BEGIN SELECT RAISE(ABORT, 'a saved version never changes'); END;
  CREATE TRIGGER versions_are_kept BEFORE DELETE ON versions
    BEGIN SELECT RAISE(ABORT, 'a saved version is never deleted'); END;
  -- INSERT OR REPLACE deletes without the trigger above.
  CREATE TRIGGER versions_are_not_replaced BEFORE INSERT ON versions
    WHEN EXISTS (SELECT 1 FROM versions WHERE piece = NEW.piece AND (number = NEW.number OR version = NEW.version))
    BEGIN SELECT RAISE(ABORT, 'a saved version is never replaced'); END;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export const schemaVersion = (db: DB) => db.pragma("user_version", { simple: true }) as number;

/** Bring the schema up to this build's. All of it is applied, or nothing. */
export function migrate(db: DB): void {
  db.transaction(() => {
    const from = schemaVersion(db);
    if (from > SCHEMA_VERSION) {
      throw new Error(`The database has schema ${from}, and this release knows only up to ${SCHEMA_VERSION}. Run the release that made it, or restore the backup made before it.`);
    }
    for (const sql of MIGRATIONS.slice(from)) db.exec(sql);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}

/** A database that is there already, as it is: whatever its schema, and without changing it. */
export const openExisting = (path: string): DB => new Database(path, { fileMustExist: true, timeout: 5000 });

export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { timeout: 5000 });
  try {
    db.pragma("journal_mode = WAL");
    // A save that was answered is on the disk, even if the power fails next. WAL's usual setting can lose the last few.
    db.pragma("synchronous = FULL");
    db.pragma("foreign_keys = ON");
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
