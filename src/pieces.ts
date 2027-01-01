import { createHash } from "node:crypto";
import { z } from "zod";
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

/** What a piece is written for, such as a catalogue in Concept Clusters. */
export interface Target {
  kind: string;
  id: string;
}

/**
 * What a version has besides its source, and also changes what readers see. The names are those of iasp-mcp's
 * arguments. A title, summary and tags are not here: they are in the source's front matter.
 */
export interface Details {
  for: Target | null;
  /** Which passages are shown; null for iasp-mcp's default. */
  stage: "final" | "draft" | null;
  /** A citation style that iasp-mcp has, by name; null for its default. */
  csl: string | null;
  /** BibTeX for sources that the library doesn't hold. */
  bibtex_content: string | null;
  /** Who wrote it, in provenance-mcp's shape (its `provenance` object). */
  credit: Record<string, unknown> | null;
}

/** A detail that is left out stays as it is in the base version, and null takes it out. */
export interface SaveRequest extends Partial<Details> {
  /** The version the save starts from; null for a new piece. */
  base_version: string | null;
  /** The whole source. A save never has both this and `changes`. With neither, the source stays as it is. */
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

/** A version with everything in it. */
export type FullVersion = Version & Details & { source: string };

export type SaveResult =
  | { result: "saved"; version: string }
  /** The source and details are the current ones already, so there is no new version. */
  | { result: "unchanged"; version: string }
  /** The piece has moved on. `current` is null when there is no such piece. */
  | { result: "stale"; current: ({ version: string; source: string } & Details) | null }
  | { result: "bad-changes"; problems: ChangeProblem[] };

/** The request can't be a save at all, whatever is stored. */
export class SaveError extends Error {}

/** A piece's permanent name, as in its address: `why-tides-turn`. */
export const PIECE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME = 100;
/** Why this can't name a piece, or null when it can. */
export const nameProblem = (name: string) =>
  PIECE_NAME.test(name) && name.length <= MAX_NAME ? null : `'${name}' can't name a piece: use lowercase letters, digits and single hyphens, ${MAX_NAME} characters at most.`;
const MAX_TARGET_ID = 200;
/** As long as iasp-mcp will check and preview. A long book chapter is about 150,000 characters. */
export const MAX_SOURCE = 500_000;
/** Why this can't be a piece's source, or null when it can. */
export function sourceProblem(source: string): string | null {
  if (source.length > MAX_SOURCE) return `The source would have ${source.length} characters, and ${MAX_SOURCE} is the most a piece can have.`;
  // Half of a character pair has no UTF-8 form, so it would be stored as something else.
  return source.isWellFormed() ? null : "The source has half of a character pair in it, which can't be stored as it is.";
}
const MAX_BIBTEX = 200_000;
const MAX_CREDIT = 50_000;

const COLUMNS = "version, number, base, saved_by, saver_kind, saved_at";
const FULL = `${COLUMNS}, source, for_kind, for_id, stage, csl, bibtex_content, credit`;
type FullRow = Version & Pick<Details, "stage" | "csl" | "bibtex_content"> & { source: string; for_kind: string | null; for_id: string | null; credit: string | null };

const targetOf = (kind: string | null, id: string | null): Target | null => (kind === null || id === null ? null : { kind, id });
function fromRow(row: unknown): FullVersion | null {
  if (!row) return null;
  const { for_kind, for_id, credit, ...rest } = row as FullRow;
  return { ...rest, for: targetOf(for_kind, for_id), credit: credit === null ? null : (JSON.parse(credit) as Record<string, unknown>) };
}
const detailsOf = ({ for: target, stage, csl, bibtex_content, credit }: Details): Details => ({ for: target, stage, csl, bibtex_content, credit });

export const NO_DETAILS: Details = { for: null, stage: null, csl: null, bibtex_content: null, credit: null };

const someone = z.string().regex(/\S/);
/** Only the shape. provenance-mcp has the rules about what a credit may say. */
const CREDIT = z.looseObject({ contributors: z.array(z.union([someone, z.looseObject({ name: someone })])).min(1) });

/** Why this can't be a piece's credit, or null when it can. */
export function creditProblem(credit: unknown): string | null {
  if (!CREDIT.safeParse(credit).success) return "The credit needs a list of contributors, each with a name.";
  return JSON.stringify(credit).length > MAX_CREDIT ? "The credit is too long." : null;
}

/** Throws for a detail that no piece can have, whatever is stored. */
function checkDetails({ for: target, stage, csl, bibtex_content, credit }: Partial<Details>, saver: Saver, targets: readonly string[]): void {
  if (target) {
    if (!targets.includes(target.kind)) {
      throw new SaveError(targets.length ? `A piece here can be for a ${targets.join(" or a ")}, not for a '${target.kind}'.` : "Pieces on this site aren't for anything: leave out 'for'.");
    }
    if (!PIECE_NAME.test(target.id) || target.id.length > MAX_TARGET_ID) throw new SaveError(`'${target.id}' can't be the id of a ${target.kind}.`);
  }
  if (stage && stage !== "final" && stage !== "draft") throw new SaveError("The stage is 'final' or 'draft'.");
  // A path would name a file on iasp-mcp's computer.
  if (typeof csl === "string" && !/^\w[\w.-]{0,99}$/.test(csl)) throw new SaveError("Name the citation style as iasp-mcp does, such as 'chicago-author-date'. It can't be a path.");
  if (typeof bibtex_content === "string") {
    if (!bibtex_content.trim()) throw new SaveError("The BibTeX is empty. To take it out, send null.");
    if (bibtex_content.length > MAX_BIBTEX) throw new SaveError(`The BibTeX has ${bibtex_content.length} characters, and ${MAX_BIBTEX} is the most a piece can have.`);
    if (!bibtex_content.isWellFormed()) throw new SaveError("The BibTeX has half of a character pair in it, which can't be stored as it is.");
  }
  if (credit !== undefined) {
    if (saver.kind !== "person") throw new SaveError("Only a person can change who is credited.");
    const problem = credit && creditProblem(credit);
    if (problem) throw new SaveError(problem);
  }
}

/** The piece that is for this target now, other than `piece` itself. */
const pieceFor = (db: DB, target: Target, piece: string) =>
  db
    .prepare("SELECT piece FROM versions v WHERE for_kind = ? AND for_id = ? AND piece <> ? AND number = (SELECT max(number) FROM versions WHERE piece = v.piece)")
    .pluck()
    .get(target.kind, target.id, piece) as string | undefined;

/**
 * A version's name has part of a hash of everything in it, so that after a restored backup, an editor still open on a lost
 * version 8 can't pass for one that starts from the new version 8.
 */
const versionName = (number: number, content: string) => `${number}-${createHash("sha256").update(content, "utf8").digest("hex").slice(0, 12)}`;

/** Everything in a version, as text to compare and to hash. */
const contentOf = (source: string, { for: target, stage, csl, bibtex_content, credit }: Details) =>
  JSON.stringify([source, target && [target.kind, target.id], stage, csl, bibtex_content, credit]);

export function currentVersion(db: DB, piece: string): FullVersion | null {
  return fromRow(db.prepare(`SELECT ${FULL} FROM versions WHERE piece = ? ORDER BY number DESC LIMIT 1`).get(piece));
}

/** What the piece was for before this version, and isn't in it. */
export const formerTargets = (db: DB, piece: string, { number, for: now }: Pick<FullVersion, "number" | "for">): Target[] =>
  (db.prepare("SELECT DISTINCT for_kind AS kind, for_id AS id FROM versions WHERE piece = ? AND number < ? AND for_kind IS NOT NULL ORDER BY 1, 2").all(piece, number) as Target[]).filter(
    (t) => t.kind !== now?.kind || t.id !== now.id,
  );

export function getVersion(db: DB, piece: string, version: string): FullVersion | null {
  return fromRow(db.prepare(`SELECT ${FULL} FROM versions WHERE piece = ? AND version = ?`).get(piece, version));
}

/** Every version of a piece, oldest first, without the sources and details. */
export function listVersions(db: DB, piece: string): Version[] {
  return db.prepare(`SELECT ${COLUMNS} FROM versions WHERE piece = ? ORDER BY number`).all(piece) as Version[];
}

export interface PieceSummary extends Omit<Version, "number" | "base"> {
  name: string;
  title: string | null;
  for: Target | null;
  /** How many versions it has. */
  versions: number;
}

export interface ListOptions {
  /** Text to look for in names and sources. */
  query?: string;
  /** Only the piece for this target. */
  for?: Target;
  limit?: number;
  offset?: number;
}

/** Pieces with their current versions, the latest saved first. */
export function listPieces(db: DB, { query = "", for: target, limit = 50, offset = 0 }: ListOptions = {}): { total: number; pieces: PieceSummary[] } {
  const from = `FROM versions v WHERE number = (SELECT max(number) FROM versions WHERE piece = v.piece)
    AND (@query = '' OR instr(lower(piece), lower(@query)) OR instr(lower(source), lower(@query)))
    AND (@kind IS NULL OR (for_kind = @kind AND for_id = @id))`;
  const where = { query, kind: target?.kind ?? null, id: target?.id ?? null };
  const { total } = db.prepare(`SELECT count(*) AS total ${from}`).get(where) as { total: number };
  const rows = db
    .prepare(`SELECT piece AS name, source, for_kind, for_id, version, number AS versions, saved_by, saver_kind, saved_at ${from} ORDER BY saved_at DESC, piece LIMIT @limit OFFSET @offset`)
    .iterate({ ...where, limit, offset }) as IterableIterator<Omit<PieceSummary, "title" | "for"> & Pick<FullRow, "source" | "for_kind" | "for_id">>;
  // One at a time, so that a long list of long pieces isn't all in memory.
  const pieces: PieceSummary[] = [];
  for (const { name, source, for_kind, for_id, ...rest } of rows) pieces.push({ name, title: titleOf(source), for: targetOf(for_kind, for_id), ...rest });
  return { total, pieces };
}

/** The source that a save would leave, from the version it starts from. */
export function sourceAfter(current: { source: string } | null, { source, changes }: Pick<SaveRequest, "source" | "changes">): { source: string } | { problems: ChangeProblem[] } {
  if (source !== undefined) return { source };
  const before = current?.source ?? "";
  return changes === undefined ? { source: before } : applyChanges(before, changes);
}

/** `targets` are the kinds of thing that this site's pieces can be for. */
export function savePiece(db: DB, piece: string, request: SaveRequest, saver: Saver, targets: readonly string[] = [], stamped: Details["credit"] = null): SaveResult {
  const { base_version, source, changes } = request;
  const given = Object.fromEntries((Object.keys(NO_DETAILS) as (keyof Details)[]).flatMap((k) => (request[k] === undefined ? [] : [[k, request[k]]]))) as Partial<Details>;
  const misnamed = nameProblem(piece);
  if (misnamed) throw new SaveError(misnamed);
  if (source !== undefined && changes !== undefined) throw new SaveError("Send either the whole source or a list of changes.");
  if (source === undefined && changes === undefined) {
    if (base_version === null) throw new SaveError("A new piece needs its source.");
    if (!Object.keys(given).length) throw new SaveError("There is nothing to save: send the source, a list of changes, or a detail such as 'csl'.");
  }
  if (changes?.length === 0) throw new SaveError("The list of changes is empty.");
  if (!saver.name) throw new SaveError("Nobody is named as saving this.");
  checkDetails(given, saver, targets);

  // One transaction, which has the only right to write from its start: no other save, from this process or another, can
  // come between the check and the new version.
  return db
    .transaction((): SaveResult => {
      const current = currentVersion(db, piece);
      if (base_version !== (current?.version ?? null)) {
        return { result: "stale", current: current && { version: current.version, source: current.source, ...detailsOf(current) } };
      }
      const after = sourceAfter(current, request);
      if ("problems" in after) return { result: "bad-changes", problems: after.problems };
      const next = after.source;
      const unfit = sourceProblem(next);
      if (unfit) throw new SaveError(unfit);
      const before = current ? detailsOf(current) : NO_DETAILS;
      const details = { ...before, ...given, ...(stamped && { credit: stamped }) };
      const content = contentOf(next, details);
      if (current && content === contentOf(current.source, before)) return { result: "unchanged", version: current.version };
      // Readers get one essay for a catalogue, so two pieces can't both be its essay.
      const taken = given.for && pieceFor(db, given.for, piece);
      if (taken) throw new SaveError(`'${taken}' is already the piece for the ${given.for!.kind} '${given.for!.id}'.`);

      const saved_at = new Date().toISOString();
      if (!current) db.prepare("INSERT INTO pieces (name, created_at) VALUES (?, ?)").run(piece, saved_at);
      const number = (current?.number ?? 0) + 1;
      const version = versionName(number, content);
      db.prepare("INSERT INTO versions (piece, number, version, base, source, saved_by, saver_kind, saved_at, for_kind, for_id, stage, csl, bibtex_content, credit) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        piece, number, version, base_version, next, saver.name, saver.kind, saved_at,
        details.for?.kind ?? null, details.for?.id ?? null, details.stage, details.csl, details.bibtex_content, details.credit && JSON.stringify(details.credit),
      );
      return { result: "saved", version };
    })
    .immediate();
}
