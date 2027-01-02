import type { DB } from "./db.js";
import { approvedVersion, listReviews, type Review } from "./reviews.js";

/**
 * Where each piece is public, as people recorded it. Like reviews, this is only ever added to. What follows from it,
 * such as whether a place is behind, is worked out here and never stored.
 */

/** The Ghost site that drafts go to. Every other destination is published to by hand. */
export const GHOST = "Ghost";

interface Publication {
  id: number;
  destination: string;
  /** Null when it was taken down. */
  version: string | null;
  url: string | null;
  /** What was changed in Ghost after the version was sent, such as `text`. */
  changed: string[];
  /** What of that couldn't be compared, so that a change there isn't known. */
  unchecked: string[];
  recorded_by: string;
  recorded_at: string;
}

/**
 * - `behind`: an earlier approved version is there.
 * - `not approved`: what is there was never approved. Ghost lets a person publish any draft.
 */
export type PlaceState = "not published" | "current" | "behind" | "not approved";

export interface Place {
  destination: string;
  state: PlaceState;
  version: string | null;
  url: string | null;
  changed: string[];
  unchecked: string[];
  /** The record this is from; null when there is none. A form sends it back, to show what the person saw. */
  record: number | null;
  recorded_by: string | null;
  recorded_at: string | null;
  /** Whether this is the address that stands for the piece. */
  main: boolean;
}

/** A piece's records, the earliest first. */
export const listPublications = (db: DB, piece: string): Publication[] =>
  db
    .prepare("SELECT id, destination, version, url, changed, unchecked, recorded_by, recorded_at FROM publications WHERE piece = ? ORDER BY id")
    .all(piece)
    .map((row) => {
      const { changed, unchecked } = row as { changed: string; unchecked: string };
      return { ...(row as Publication), changed: JSON.parse(changed) as string[], unchecked: JSON.parse(unchecked) as string[] };
    });

/**
 * Where the piece stands in each of the site's destinations, and in any other where it still is. Its main address is in
 * the place that a person chose last. If it isn't published there, it is in the one where it has been the longest.
 */
export function placesOf(db: DB, piece: string, destinations: readonly string[], reviews: Review[] = listReviews(db, piece)): Place[] {
  const records = listPublications(db, piece);
  const approved = approvedVersion(reviews);
  const wasApproved = new Set(reviews.filter((r) => r.decision === "approved").map((r) => r.version));
  const last = new Map<string, Publication>();
  const since = new Map<string, number>();
  for (const r of records) {
    last.set(r.destination, r);
    if (r.version === null) since.delete(r.destination);
    else if (!since.has(r.destination)) since.set(r.destination, r.id);
  }
  const chosen = db.prepare("SELECT destination FROM main_places WHERE piece = ? ORDER BY id DESC LIMIT 1").pluck().get(piece) as string | undefined;
  const main = chosen !== undefined && since.has(chosen) ? chosen : [...since].sort((a, b) => a[1] - b[1])[0]?.[0];
  return [...new Set([...destinations, ...since.keys()])].map((destination) => {
    const r = last.get(destination);
    const version = r?.version ?? null;
    const state = version === null ? "not published" : version === approved ? "current" : wasApproved.has(version) ? "behind" : "not approved";
    return { destination, state, version, url: r?.url ?? null, changed: r?.changed ?? [], unchecked: r?.unchecked ?? [], record: r?.id ?? null, recorded_by: r?.recorded_by ?? null, recorded_at: r?.recorded_at ?? null, main: destination === main };
  });
}

/** How many pieces are public somewhere, by the latest record for each place. */
export const countPublished = (db: DB) =>
  db.prepare("SELECT count(DISTINCT piece) FROM publications p WHERE version IS NOT NULL AND id = (SELECT max(id) FROM publications WHERE piece = p.piece AND destination = p.destination)").pluck().get() as number;

/** The pieces that are or were public somewhere. */
export const publishedSomewhere = (db: DB) => db.prepare("SELECT DISTINCT piece FROM publications ORDER BY piece").pluck().all() as string[];

export const wasApproved = (reviews: Review[], version: string) => reviews.some((r) => r.version === version && r.decision === "approved");

/** The pieces that have a place with an earlier version than the approved one. */
export const behindSomewhere = (db: DB): { piece: string; places: Place[] }[] =>
  publishedSomewhere(db)
    .map((piece) => ({ piece, places: placesOf(db, piece, []).filter((p) => p.state === "behind") }))
    .filter(({ places }) => places.length > 0);

/** What is at a destination, or null when it was taken down. */
export type WhatIsThere = { version: string; url: string; changed?: string[]; unchecked?: string[] } | null;

/**
 * Record what is at a destination. Recording what stands already does nothing. `seen` is the last record that the
 * person saw there: if there is a newer one, this answers false and records nothing. Leave it out to record anyway.
 */
export function recordPublication(db: DB, piece: string, destination: string, there: WhatIsThere, by: string, seen?: number | null): boolean {
  return db
    .transaction((): boolean => {
      const last = listPublications(db, piece).filter((r) => r.destination === destination).at(-1);
      const facts = (r: WhatIsThere | Publication | undefined) => JSON.stringify([r?.version ?? null, r?.url ?? null, r?.changed ?? [], r?.unchecked ?? []]);
      if (facts(there) === facts(last)) return true;
      if (seen !== undefined && seen !== (last?.id ?? null)) return false;
      db.prepare("INSERT INTO publications (piece, destination, version, url, changed, unchecked, recorded_by, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        piece, destination, there?.version ?? null, there?.url ?? null, JSON.stringify(there?.changed ?? []), JSON.stringify(there?.unchecked ?? []), by, new Date().toISOString(),
      );
      return true;
    })
    .immediate();
}

/** Make a destination's address the piece's main one. False when the piece isn't published there. */
export function chooseMain(db: DB, piece: string, destination: string, person: string): boolean {
  return db
    .transaction((): boolean => {
      const place = placesOf(db, piece, []).find((p) => p.destination === destination);
      if (!place) return false;
      if (!place.main) db.prepare("INSERT INTO main_places (piece, destination, chosen_by, chosen_at) VALUES (?, ?, ?, ?)").run(piece, destination, person, new Date().toISOString());
      return true;
    })
    .immediate();
}
