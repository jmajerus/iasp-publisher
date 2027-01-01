import { z } from "zod";
import { type DB, tryOut } from "./db.js";
import { changedInPost, NOT_PUBLIC } from "./ghost.js";
import { ghostDetails, type GhostPost, type Iasp, isLink } from "./iasp.js";
import { currentVersion, SaveError, type Saver, savePiece } from "./pieces.js";
import { GHOST, recordPublication } from "./publications.js";
import { decide, type GhostDraft, listReviews, recordReview, type State, stateOf } from "./reviews.js";
import { notItsPost } from "./sending.js";
import type { Settings } from "./settings.js";

/**
 * Copies pieces in from wherever they were kept before, each with its credit and its Ghost post. Only a command on the
 * server does this (import.ts): it records approvals, which no address of the app does without a person's sign-in.
 */

/** The whole of a piece: what is left out of it, it doesn't have. */
const PIECE = z.strictObject({
  name: z.string(),
  source: z.string(),
  for: z.strictObject({ kind: z.string(), id: z.string() }).nullable().default(null),
  stage: z.enum(["final", "draft"]).nullable().default(null),
  csl: z.string().nullable().default(null),
  bibtex_content: z.string().nullable().default(null),
  credit: z.record(z.string(), z.unknown()).nullable().default(null),
  /** The post that iasp-mcp made from this source, and what it answered then. */
  ghost: z
    .strictObject({ post_id: z.string().min(1), rendered_sha256: z.string().regex(/^[0-9a-f]{64}$/), iasp: z.unknown().optional() })
    .nullable()
    .default(null),
});
export const PIECES_FILE = z.strictObject({
  /** Where they were kept, for the record. */
  from: z.string().trim().min(1).max(50),
  pieces: z.array(PIECE).min(1),
});
export type PiecesFile = z.infer<typeof PIECES_FILE>;
type Piece = PiecesFile["pieces"][number];

export interface Imported {
  name: string;
  /** `changed here`: someone worked on it in this app, so it was left alone. */
  outcome: "new" | "updated" | "same" | "changed here";
  state: State;
  /** Where the public finds it, or null. */
  url: string | null;
  notes: string[];
}
export interface ImportResult {
  pieces: Imported[];
  /** Each is a reason why nothing at all was copied. */
  problems: string[];
}

/** Whether anyone but `by` did anything to a piece. */
const touched = (db: DB, piece: string, by: string) =>
  db
    .prepare(
      `SELECT 1 FROM versions WHERE piece = @piece AND saved_by <> @by
       UNION ALL SELECT 1 FROM reviews r LEFT JOIN decisions d ON d.review = r.id WHERE r.piece = @piece AND (r.sent_by <> @by OR d.decided_by <> @by)
       UNION ALL SELECT 1 FROM publications WHERE piece = @piece AND recorded_by <> @by
       LIMIT 1`,
    )
    .get({ piece, by }) !== undefined;

/** What sending the piece would have recorded of its post. */
function asSent(ghost: NonNullable<Piece["ghost"]>, post: GhostPost): GhostDraft | null {
  const details = ghostDetails(post);
  if (!details || !["published", ...NOT_PUBLIC].includes(post.status ?? "") || post.body_sha256 === undefined || !isLink(post.url)) return null;
  return {
    id: ghost.post_id,
    title: details.title,
    preview_url: post.url,
    editor_url: new URL(`/ghost/#/editor/post/${ghost.post_id}`, post.url).href,
    url_when_published: post.url,
    rendered_sha256: ghost.rendered_sha256,
    // As Ghost has them now. What they were when it was sent isn't known.
    details,
    iasp: ghost.iasp ?? null,
    warnings: [],
  };
}

function copyPiece(db: DB, targets: readonly string[], saver: Saver, { name, ghost, ...rest }: Piece, post: GhostPost | null): Imported {
  const before = currentVersion(db, name);
  const answer = (outcome: Imported["outcome"], url: string | null, notes: string[] = []): Imported => ({ name, outcome, state: stateOf(currentVersion(db, name)!.version, listReviews(db, name)), url, notes });
  if (before && touched(db, name, saver.name)) return answer("changed here", null);
  const saved = savePiece(db, name, { base_version: before?.version ?? null, ...rest }, saver, targets);
  if (!("version" in saved)) throw new Error(`${name}: ${saved.result}`); // no one else can write during the transaction
  const { version } = saved;
  const outcome = !before ? "new" : saved.result === "saved" ? "updated" : "same";
  if (!ghost || !post) return answer(outcome, null);
  if (post.outcome === "not in Ghost") return answer(outcome, null, ["Its post isn't in Ghost any more. Sending it for review makes a new one."]);

  const problem = notItsPost(db, name, rest.for, ghost.post_id, post);
  if (problem) throw new SaveError(problem);
  const sent = asSent(ghost, post);
  if (!sent) throw new SaveError("iasp-mcp's answer doesn't say what Ghost has.");
  // A person published it there, which was the approval where it was kept before.
  const isPublic = post.status === "published";
  const { changed, unchecked } = changedInPost(post, sent);
  const notes = changed.length ? ["Someone changed its text in Ghost after it was sent, and the source doesn't have that change."] : [];
  const url = isPublic ? post.url! : null;
  const [last] = listReviews(db, name);
  // A post's address changes when it is published, so this tells that too.
  if (last?.version === version && JSON.stringify(last.ghost) === JSON.stringify(sent)) return answer(outcome, url, notes);
  const review = recordReview(db, name, version, sent, saver);
  if (isPublic) decide(db, name, review, "approved", "It was published in Ghost before it was copied here.", saver.name);
  recordPublication(db, name, GHOST, isPublic ? { version, url: post.url!, changed, unchecked } : null, saver.name);
  return answer(before ? "updated" : "new", url, notes);
}

/**
 * Copies all of them, or none when there is a problem with any, or without `apply`. What it answers is the same
 * either way. Doing it again brings the copies up to date, except any that someone has worked on here.
 */
export async function importPieces(db: DB, { targets, ghostDrafts, authorName }: Pick<Settings, "targets" | "ghostDrafts" | "authorName">, iasp: Pick<Iasp, "post">, { from, pieces }: PiecesFile, apply: boolean): Promise<ImportResult> {
  const unusable = !ghostDrafts && pieces.some((p) => p.ghost) ? ["They have Ghost posts, and this site doesn't use Ghost."] : [];
  const posts = new Map<string, GhostPost>();
  for (const { name, ghost } of unusable.length ? [] : pieces) {
    if (!ghost) continue;
    const got = await iasp.post(ghost.post_id);
    if ("problem" in got) unusable.push(`${name}: its Ghost post can't be read. ${got.problem}`);
    else posts.set(name, got.answer);
  }
  if (new Set(pieces.map((p) => p.name)).size < pieces.length) unusable.push("The file names a piece twice.");
  if (unusable.length) return { pieces: [], problems: unusable };

  const saver: Saver = { name: `${authorName}, copying from ${from}`, kind: "person" };
  return tryOut(
    db,
    (): ImportResult => {
      const problems: string[] = [];
      const copied = pieces.flatMap((piece) => {
        try {
          return [copyPiece(db, targets, saver, piece, posts.get(piece.name) ?? null)];
        } catch (error) {
          if (!(error instanceof SaveError)) throw error;
          problems.push(`${piece.name}: ${error.message}`);
          return [];
        }
      });
      return { pieces: copied, problems };
    },
    ({ problems }) => apply && !problems.length,
  );
}
