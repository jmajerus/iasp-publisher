import { createHash } from "node:crypto";
import { applyChanges, type Change, type ChangeProblem } from "./changes.js";
import type { DB } from "./db.js";
import { titleOf } from "./title.js";

/**
 * Where pieces (essays or blog posts) are kept, by the save rules in iasp-mcp's docs/editor-and-resolved-document.md.
 * The editor, the API for agents and any script all save through `savePiece`.
 */

/** Who is saving: a person from their sign-in, or an agent, as iasp-mcp knows it from the MCP connection. */
export interface Saver {
  name: string;
  kind: "person" | "agent";
}

export interface SaveRequest {
  /** The version the save starts from; null for a new piece. */
  base_version: string | null;
  /** The whole source. A save has this or `changes`, never both. */
  source?: string;
  changes?: Change[];
}

export interface Version {
  /** What callers name it by. They should read nothing into it. */
  version: string;
  /** Its place in the piece's history, from 1. */
  number: number;
  /** The version it was made from; null for the first. */
  base: string | null;
  saved_by: string;
  saver_kind: Saver["kind"];
  saved_at: string;
}

export type SaveResult =
  | { result: "saved"; version: string }
  /** The source is the current one already, so there is no new version. */
  | { result: "unchanged"; version: string }
  /** The piece has moved on. `current` is null when there is no such piece. */
  | { result: "stale"; current: { version: string; source: string } | null }
  | { result: "bad-changes"; problems: ChangeProblem[] };

/** The request can't be a save at all, whatever is stored. */
export class SaveError extends Error {}

/** A piece's permanent name, as in its address: `why-tides-turn`. */
export const PIECE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME = 100;
/** As long as iasp-mcp will check and preview. A long book chapter is about 150,000 characters. */
export const MAX_SOURCE = 500_000;

const COLUMNS = "version, number, base, saved_by, saver_kind, saved_at";

/**
 * A version's name has part of a hash of its source, so that after a restored backup, an editor still open on a lost
 * version 8 can't pass for one that starts from the new version 8.
 */
const versionName = (number: number, source: string) => `${number}-${createHash("sha256").update(source, "utf8").digest("hex").slice(0, 12)}`;

export function currentVersion(db: DB, piece: string): (Version & { source: string }) | null {
  return (db.prepare(`SELECT ${COLUMNS}, source FROM versions WHERE piece = ? ORDER BY number DESC LIMIT 1`).get(piece) as Version & { source: string }) ?? null;
}

export function getVersion(db: DB, piece: string, version: string): (Version & { source: string }) | null {
  return (db.prepare(`SELECT ${COLUMNS}, source FROM versions WHERE piece = ? AND version = ?`).get(piece, version) as Version & { source: string }) ?? null;
}

/** Every version of a piece, oldest first, without the sources. */
export function listVersions(db: DB, piece: string): Version[] {
  return db.prepare(`SELECT ${COLUMNS} FROM versions WHERE piece = ? ORDER BY number`).all(piece) as Version[];
}

export interface PieceSummary extends Omit<Version, "number" | "base"> {
  name: string;
  title: string | null;
  /** How many versions it has. */
  versions: number;
}

/** Pieces with their current versions, the latest saved first. `query` is looked for in names and sources. */
export function listPieces(db: DB, { query = "", limit = 50, offset = 0 }: { query?: string; limit?: number; offset?: number } = {}): { total: number; pieces: PieceSummary[] } {
  const from = `FROM versions v WHERE number = (SELECT max(number) FROM versions WHERE piece = v.piece)
    AND (@query = '' OR instr(lower(piece), lower(@query)) OR instr(lower(source), lower(@query)))`;
  const { total } = db.prepare(`SELECT count(*) AS total ${from}`).get({ query }) as { total: number };
  const rows = db
    .prepare(`SELECT piece AS name, source, version, number AS versions, saved_by, saver_kind, saved_at ${from} ORDER BY saved_at DESC, piece LIMIT @limit OFFSET @offset`)
    .iterate({ query, limit, offset }) as IterableIterator<Omit<PieceSummary, "title"> & { source: string }>;
  // One at a time, so that a long list of long pieces isn't all in memory.
  const pieces: PieceSummary[] = [];
  for (const { name, source, ...rest } of rows) pieces.push({ name, title: titleOf(source), ...rest });
  return { total, pieces };
}

export function savePiece(db: DB, piece: string, request: SaveRequest, saver: Saver): SaveResult {
  const { base_version, source, changes } = request;
  if (!PIECE_NAME.test(piece) || piece.length > MAX_NAME) {
    throw new SaveError(`'${piece}' can't name a piece: use lowercase letters, digits and single hyphens, ${MAX_NAME} characters at most.`);
  }
  if ((source === undefined) === (changes === undefined)) throw new SaveError("Send either the whole source or a list of changes.");
  if (changes?.length === 0) throw new SaveError("The list of changes is empty.");
  if (!saver.name) throw new SaveError("Nobody is named as saving this.");

  // One transaction, which has the only right to write from its start: no other save, from this process or another, can
  // come between the check and the new version.
  return db
    .transaction((): SaveResult => {
      const current = currentVersion(db, piece);
      if (base_version !== (current?.version ?? null)) {
        return { result: "stale", current: current && { version: current.version, source: current.source } };
      }
      let next: string;
      if (source !== undefined) next = source;
      else {
        const applied = applyChanges(current?.source ?? "", changes!);
        if ("problems" in applied) return { result: "bad-changes", problems: applied.problems };
        next = applied.source;
      }
      if (next.length > MAX_SOURCE) throw new SaveError(`The source would have ${next.length} characters, and ${MAX_SOURCE} is the most a piece can have.`);
      // Half of a character pair has no UTF-8 form, so it would be stored as something else.
      if (!next.isWellFormed()) throw new SaveError("The source has half of a character pair in it, which can't be stored as it is.");
      if (current && next === current.source) return { result: "unchanged", version: current.version };

      const saved_at = new Date().toISOString();
      if (!current) db.prepare("INSERT INTO pieces (name, created_at) VALUES (?, ?)").run(piece, saved_at);
      const number = (current?.number ?? 0) + 1;
      const version = versionName(number, next);
      db.prepare("INSERT INTO versions (piece, number, version, base, source, saved_by, saver_kind, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        piece, number, version, base_version, next, saver.name, saver.kind, saved_at,
      );
      return { result: "saved", version };
    })
    .immediate();
}
