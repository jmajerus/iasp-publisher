import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

export type DB = Database.Database;

/**
 * Each entry takes the database from the schema before it to the next. `PRAGMA user_version` counts those applied, so an
 * entry that has been released is never edited: add another.
 */
export const MIGRATIONS: readonly string[] = [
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
  // What else readers see the result of. Each version has all of it, so that approving one approves these too.
  `
  ALTER TABLE versions ADD COLUMN for_kind TEXT;
  ALTER TABLE versions ADD COLUMN for_id TEXT CHECK ((for_id IS NULL) = (for_kind IS NULL));
  ALTER TABLE versions ADD COLUMN stage TEXT CHECK (stage IN ('final', 'draft'));
  ALTER TABLE versions ADD COLUMN csl TEXT;
  ALTER TABLE versions ADD COLUMN bibtex_content TEXT;
  ALTER TABLE versions ADD COLUMN credit TEXT CHECK (json_valid(credit));
  `,
  // What was sent for review, and what a person decided about it. Both are kept as they were, like the versions.
  `
  CREATE TABLE reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    piece TEXT NOT NULL,
    version TEXT NOT NULL,
    sent_by TEXT NOT NULL,
    sender_kind TEXT NOT NULL CHECK (sender_kind IN ('person', 'agent')),
    sent_at TEXT NOT NULL,
    ghost TEXT CHECK (json_valid(ghost)),
    FOREIGN KEY (piece, version) REFERENCES versions (piece, version)
  ) STRICT;
  CREATE INDEX reviews_of_a_piece ON reviews (piece, id);

  CREATE TABLE decisions (
    review INTEGER PRIMARY KEY REFERENCES reviews (id),
    decision TEXT NOT NULL CHECK (decision IN ('approved', 'changes')),
    decided_by TEXT NOT NULL,
    decided_at TEXT NOT NULL,
    note TEXT
  ) STRICT;

  CREATE TRIGGER reviews_never_change BEFORE UPDATE ON reviews
    BEGIN SELECT RAISE(ABORT, 'a review never changes'); END;
  CREATE TRIGGER reviews_are_kept BEFORE DELETE ON reviews
    BEGIN SELECT RAISE(ABORT, 'a review is never deleted'); END;
  CREATE TRIGGER reviews_are_not_replaced BEFORE INSERT ON reviews
    WHEN EXISTS (SELECT 1 FROM reviews WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'a review is never replaced'); END;
  CREATE TRIGGER decisions_never_change BEFORE UPDATE ON decisions
    BEGIN SELECT RAISE(ABORT, 'a decision never changes'); END;
  CREATE TRIGGER decisions_are_kept BEFORE DELETE ON decisions
    BEGIN SELECT RAISE(ABORT, 'a decision is never deleted'); END;
  CREATE TRIGGER decisions_are_not_replaced BEFORE INSERT ON decisions
    WHEN EXISTS (SELECT 1 FROM decisions WHERE review = NEW.review)
    BEGIN SELECT RAISE(ABORT, 'a decision is never replaced'); END;
  `,
  // What is known of the clients of agents that provenance-mcp couldn't credit at the time. A row goes when it can.
  `
  CREATE TABLE waiting_credits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    piece TEXT NOT NULL,
    version TEXT NOT NULL,
    client TEXT NOT NULL CHECK (json_valid(client)),
    UNIQUE (piece, client),
    FOREIGN KEY (piece, version) REFERENCES versions (piece, version)
  ) STRICT;
  `,
  // What a person recorded about where a piece is public. A row without a version says that it was taken down there.
  `
  CREATE TABLE publications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    piece TEXT NOT NULL REFERENCES pieces (name),
    destination TEXT NOT NULL,
    version TEXT,
    url TEXT CHECK ((url IS NULL) = (version IS NULL)),
    changed TEXT NOT NULL CHECK (json_valid(changed)),
    unchecked TEXT NOT NULL CHECK (json_valid(unchecked)),
    recorded_by TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    FOREIGN KEY (piece, version) REFERENCES versions (piece, version)
  ) STRICT;
  CREATE INDEX publications_of_a_piece ON publications (piece, id);

  CREATE TABLE main_places (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    piece TEXT NOT NULL REFERENCES pieces (name),
    destination TEXT NOT NULL,
    chosen_by TEXT NOT NULL,
    chosen_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX main_places_of_a_piece ON main_places (piece, id);

  CREATE TRIGGER publications_never_change BEFORE UPDATE ON publications
    BEGIN SELECT RAISE(ABORT, 'a publication never changes'); END;
  CREATE TRIGGER publications_are_kept BEFORE DELETE ON publications
    BEGIN SELECT RAISE(ABORT, 'a publication is never deleted'); END;
  CREATE TRIGGER publications_are_not_replaced BEFORE INSERT ON publications
    WHEN EXISTS (SELECT 1 FROM publications WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'a publication is never replaced'); END;
  CREATE TRIGGER main_places_never_change BEFORE UPDATE ON main_places
    BEGIN SELECT RAISE(ABORT, 'a chosen main place never changes'); END;
  CREATE TRIGGER main_places_are_kept BEFORE DELETE ON main_places
    BEGIN SELECT RAISE(ABORT, 'a chosen main place is never deleted'); END;
  CREATE TRIGGER main_places_are_not_replaced BEFORE INSERT ON main_places
    WHEN EXISTS (SELECT 1 FROM main_places WHERE id = NEW.id)
    BEGIN SELECT RAISE(ABORT, 'a chosen main place is never replaced'); END;
  `,
  // Text that is being written in an editor on someone's computer. Unlike a version, it changes with every save there.
  `
  CREATE TABLE working_texts (
    id TEXT PRIMARY KEY,
    piece TEXT NOT NULL UNIQUE,
    base_version TEXT,
    source TEXT NOT NULL,
    revision INTEGER NOT NULL,
    changed_at TEXT NOT NULL
  ) STRICT;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

export const schemaVersion = (db: DB) => db.pragma("user_version", { simple: true }) as number;

/** Bring the schema up to this build's. All of it is applied, or nothing. */
export function migrate(db: DB): void {
  db.transaction(() => {
    const from = schemaVersion(db);
    if (from > SCHEMA_VERSION) {
      throw new Error(`The database has schema ${from}, and this release knows only up to ${SCHEMA_VERSION}. Run the release that made it, or put back the database from before it.`);
    }
    for (const sql of MIGRATIONS.slice(from)) db.exec(sql);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}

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

/** Does `act` in one transaction, and undoes it unless `keep` says to keep what came of it. */
export function tryOut<T>(db: DB, act: () => T, keep: (result: T) => boolean = () => false): T {
  let result: T | undefined;
  const undo = new Error("undo");
  try {
    db.transaction(() => {
      result = act();
      if (!keep(result)) throw undo;
    }).immediate();
  } catch (error) {
    if (error !== undo) throw error;
  }
  return result!;
}
