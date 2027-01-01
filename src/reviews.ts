import type { DB } from "./db.js";
import { currentVersion, type Saver, type Target } from "./pieces.js";

/**
 * What was sent for review, and what a person decided. Both are only ever added to. Which version is approved follows
 * from them, so it can't disagree with them.
 */

export interface GhostDetails {
  title: string;
  excerpt: string | null;
  tags: string[];
}

/** The Ghost post that a review is of, as iasp-mcp answered when the version was sent. */
export interface GhostDraft {
  id: string;
  title: string;
  preview_url: string;
  editor_url: string;
  url_when_published: string;
  /** The fingerprint of the body that was sent. Another one in Ghost means someone edited it there. */
  rendered_sha256: string;
  /** What else a save writes: as Ghost had it after this one, or will have it. Null when that couldn't be read. */
  details: GhostDetails | null;
  /** Which IASP rendered it. */
  iasp: unknown;
  warnings: string[];
  /**
   * Only for a post that was public. Nothing was written to it: this is what publishing the version would write, in
   * place of what the post had at this moment.
   */
  replaces?: { updated_at: string };
}

export type Decision = "approved" | "changes";

export interface Review {
  id: number;
  piece: string;
  version: string;
  sent_by: string;
  sender_kind: Saver["kind"];
  sent_at: string;
  /** Null on a site that makes no Ghost drafts. */
  ghost: GhostDraft | null;
  decision: Decision | null;
  decided_by: string | null;
  decided_at: string | null;
  /** What should change, when that is what was decided. */
  note: string | null;
}

export type State = "draft" | "in review" | "changes requested" | "approved" | "changed since approval";

const SELECT = "SELECT r.id, r.piece, r.version, r.sent_by, r.sender_kind, r.sent_at, r.ghost, d.decision, d.decided_by, d.decided_at, d.note FROM reviews r LEFT JOIN decisions d ON d.review = r.id";
const fromRow = (row: unknown): Review => {
  const { ghost, ...rest } = row as Omit<Review, "ghost"> & { ghost: string | null };
  return { ...rest, ghost: ghost === null ? null : (JSON.parse(ghost) as GhostDraft) };
};

/** A piece's reviews, the latest first. */
export const listReviews = (db: DB, piece: string): Review[] => db.prepare(`${SELECT} WHERE r.piece = ? ORDER BY r.id DESC`).all(piece).map(fromRow);

/** The last version that a person approved, or null. */
export const approvedVersion = (reviews: Review[]): string | null => reviews.find((r) => r.decision === "approved")?.version ?? null;

/**
 * The changes a person asked for last, until a version is approved. They stand while the piece is revised and sent
 * again, when its state no longer shows them.
 */
export function requestedChanges(reviews: Review[]): { version: string; note: string | null; by: string | null; at: string | null } | null {
  const last = reviews.find((r) => r.decision);
  return last?.decision === "changes" ? { version: last.version, note: last.note, by: last.decided_by, at: last.decided_at } : null;
}

/**
 * Another piece that this Ghost post may be of: one that was sent to it, or one that ever was for the same target. A
 * post keeps its tag when its piece gets another target, and a send whose answer was lost left a post that no review
 * names.
 */
export const otherPieceOf = (db: DB, piece: string, post: string, target: Target): string | null =>
  (db
    .prepare(
      `SELECT piece FROM reviews WHERE piece <> @piece AND json_extract(ghost, '$.id') = @post
       UNION SELECT piece FROM versions WHERE piece <> @piece AND for_kind = @kind AND for_id = @id
       LIMIT 1`,
    )
    .pluck()
    .get({ piece, post, kind: target.kind, id: target.id }) as string | undefined) ?? null;

/** Where a piece stands, from its current version and its reviews. */
export function stateOf(current: string, reviews: Review[]): State {
  const latest = reviews.find((r) => r.version === current);
  if (!latest) return approvedVersion(reviews) ? "changed since approval" : "draft";
  return latest.decision === null ? "in review" : latest.decision === "approved" ? "approved" : "changes requested";
}

/** The pieces whose current version waits for a person, the longest waiting first. */
export const awaitingReview = (db: DB): Review[] =>
  db
    .prepare(
      `${SELECT} WHERE d.review IS NULL
        AND r.id = (SELECT max(id) FROM reviews WHERE piece = r.piece)
        AND r.version = (SELECT version FROM versions WHERE piece = r.piece ORDER BY number DESC LIMIT 1)
      ORDER BY r.id`,
    )
    .all()
    .map(fromRow);

/**
 * Record what was sent. It is recorded even when a newer version was saved meanwhile: the draft is in Ghost, and the
 * next one has to go to the same post. Such a review can't be approved.
 */
export function recordReview(db: DB, piece: string, version: string, ghost: GhostDraft | null, sender: Saver): number {
  return Number(
    db
      .prepare("INSERT INTO reviews (piece, version, sent_by, sender_kind, sent_at, ghost) VALUES (?, ?, ?, ?, ?, ?)")
      .run(piece, version, sender.name, sender.kind, new Date().toISOString(), ghost && JSON.stringify(ghost)).lastInsertRowid,
  );
}

/** Why a decision isn't recorded: what the person saw isn't what there is now. */
export type Refusal = "no such review" | "newer version" | "sent again" | "decided";

/**
 * Record what a person decided about the review they saw. That nothing has happened since is checked in the same
 * transaction. There is no way here for an agent to decide: the name is a signed-in person's.
 */
export function decide(db: DB, piece: string, review: number, decision: Decision, note: string | null, person: string): Refusal | null {
  return db
    .transaction((): Refusal | null => {
      const reviews = listReviews(db, piece);
      const seen = reviews.find((r) => r.id === review);
      if (!seen) return "no such review";
      if (seen.decision) return "decided";
      if (seen.version !== currentVersion(db, piece)?.version) return "newer version";
      if (reviews[0].id !== review) return "sent again";
      db.prepare("INSERT INTO decisions (review, decision, decided_by, decided_at, note) VALUES (?, ?, ?, ?, ?)").run(review, decision, person, new Date().toISOString(), note);
      return null;
    })
    .immediate();
}
