import type { DB } from "./db.js";
import { ghostDetails, type GhostPost, type Iasp, isLink } from "./iasp.js";
import { formerTargets, getVersion } from "./pieces.js";
import { GHOST, listPublications, placesOf, recordPublication } from "./publications.js";
import { type GhostDraft, listReviews, type Review } from "./reviews.js";

/** What a piece's Ghost post has, and publishing an approved version there. All of this runs inside `inTurn`. */

const DETAILS = ["title", "excerpt", "tags"] as const;
const inWords = (value: unknown) => JSON.stringify(Array.isArray(value) ? value.map((t) => String(t).toLowerCase()) : value); // Ghost keeps a known tag's own capitals

/** What someone changed in Ghost after a version was sent there, by what a save writes; and what of that can't be compared. */
export function changedInPost(now: GhostPost, sent: GhostDraft): { changed: string[]; unchecked: string[] } {
  const [is, was] = [ghostDetails(now), sent.details];
  const changed: string[] = now.body_sha256 === sent.rendered_sha256 ? [] : ["text"];
  if (!is || !was) return { changed, unchecked: [...DETAILS] };
  return { changed: [...changed, ...DETAILS.filter((k) => inWords(is[k]) !== inWords(was[k]))], unchecked: [] };
}

export interface Standing {
  version: string;
  ghost: GhostDraft;
  changed: string[];
  unchecked: string[];
}

/** The versions sent to a post, the latest first, as it compares with each; and those of them that were written to it. */
function sentTo(db: DB, piece: string, now: GhostPost, reviews: Review[], post: string): { sent: Standing[]; written: Standing[] } {
  const sent = reviews.flatMap((r) => (r.ghost?.id === post ? [{ version: r.version, ghost: r.ghost, ...changedInPost(now, r.ghost) }] : []));
  // What was sent while the post was public isn't in it until it is published from here.
  const published = new Set(listPublications(db, piece).filter((p) => p.destination === GHOST).map((p) => p.version));
  return { sent, written: sent.filter((s) => !s.ghost.replaces || published.has(s.version)) };
}
const isSame = (s: Standing) => !s.changed.length && !s.unchecked.length;

/**
 * Which of the sent versions a post has now. A save replaces the whole body, so a text that none of them had is a
 * changed copy of the last one written. Null when none was written yet: a live post that a person named has its own text.
 */
export function standingIn(db: DB, piece: string, now: GhostPost, reviews: Review[], post: string): Standing | null {
  const { sent, written } = sentTo(db, piece, now, reviews, post);
  return sent.find(isSame) ?? written.find((s) => !s.changed.includes("text")) ?? written[0] ?? null;
}

/**
 * How a post differs from the last version written to it; null when none was. One sent since may be there too, when the
 * answer to publishing it was lost.
 */
export function sinceLastWritten(db: DB, piece: string, now: GhostPost, reviews: Review[], post: string): Standing | null {
  const { sent, written } = sentTo(db, piece, now, reviews, post);
  return sent.slice(0, written.length ? sent.indexOf(written[0]) : undefined).find(isSame) ?? written[0] ?? null;
}

/** What to say of a post that can be neither published nor recorded as public, or null for any other. */
const waitsInGhost = (status: string | undefined): string | null =>
  status === "scheduled" ? "Ghost will publish the post at the time that was set there. Record it once it has." : status === "sent" ? "Ghost sent the post by email only, so it has no public address to record." : null;
/** What Ghost calls a post that isn't public. Any other answer says nothing of it. */
export const NOT_PUBLIC = ["draft", "scheduled", "sent"];
const SAYS_NOTHING = "Nothing was recorded. iasp-mcp's answer doesn't say whether the post is published.";

/** Record what Ghost has. The answer is what to tell the person when nothing was recorded, or null. */
export async function recordGhost(db: DB, iasp: Iasp, piece: string, person: string): Promise<string | null> {
  const reviews = listReviews(db, piece);
  const id = reviews.find((r) => r.ghost)?.ghost?.id;
  if (!id) return "This piece has no post in Ghost yet. Sending it for review makes one.";
  const got = await iasp.post(id);
  if ("problem" in got) return `Nothing was recorded. ${got.problem}`;
  const post = got.answer;
  if (post.status === "published") {
    if (!isLink(post.url)) return "Nothing was recorded. Ghost says that the post is published, but not where.";
    // Null is an answer: the body isn't the one card that a save makes, so someone changed it in Ghost.
    if (post.body_sha256 === undefined) return "Nothing was recorded. iasp-mcp's answer has no fingerprint of the post's text, which says which version it is.";
    const there = standingIn(db, piece, post, reviews, id);
    if (!there) return "Nothing was recorded. The post still has the text that it had before this piece was first sent to it. Publish an approved version to replace it.";
    recordPublication(db, piece, GHOST, { version: there.version, url: post.url, changed: there.changed, unchecked: there.unchecked }, person);
    return null;
  }
  const gone = post.outcome === "not in Ghost";
  if (!gone && !NOT_PUBLIC.includes(post.status ?? "")) return SAYS_NOTHING;
  if (placesOf(db, piece, []).some((p) => p.destination === GHOST)) {
    recordPublication(db, piece, GHOST, null, person);
    return null;
  }
  if (gone) return "The post isn't in Ghost any more. Send the piece for review again to make a new one.";
  return waitsInGhost(post.status) ?? "The post is still a draft in Ghost. Publish it, and then record it here.";
}

const SEND_AGAIN = "Look at it there. To publish this version in its place, send the piece for review again.";

/**
 * Publish the approved `version`, if the post is still what the person decided about. Asking again is safe: when an
 * earlier try did get through, this finds that and records it. The answer is why not, or null when it is published.
 */
export async function publishToGhost(db: DB, iasp: Iasp, piece: string, version: string, person: string): Promise<string | null> {
  if (!iasp.live) return "This site isn't set up to publish to Ghost.";
  const approved = listReviews(db, piece).find((r) => r.decision === "approved");
  if (approved?.version !== version) return "Another version is approved now. Look at what it has.";
  const sent = approved.ghost;
  if (!sent) return "It was approved without a post in Ghost. Send it for review again to make one.";
  const got = await iasp.post(sent.id);
  if ("problem" in got) return got.problem;
  const now = got.answer;
  if (now.outcome === "not in Ghost") return "The post isn't in Ghost any more. Send the piece for review again to make a new one.";
  const waits = waitsInGhost(now.status);
  if (waits) return waits;
  const isPublic = now.status === "published";
  if ((!isPublic && now.status !== "draft") || !now.updated_at || now.body_sha256 === undefined) return "iasp-mcp's answer doesn't say what Ghost has.";

  const { changed, unchecked } = changedInPost(now, sent);
  const record = (post: GhostPost, { changed, unchecked } = changedInPost(post, sent)) => void recordPublication(db, piece, GHOST, { version, url: post.url!, changed, unchecked }, person);
  const replacing = sent.replaces !== undefined;
  if (!(replacing && now.updated_at === sent.replaces!.updated_at)) {
    // For a draft, a title or tag that someone set in Ghost stays as it is, and is recorded as changed there.
    if (replacing ? changed.length > 0 || unchecked.length > 0 : changed.includes("text")) return `The post in Ghost isn't as it was when this version was sent: someone changed it, or another version was sent since. ${SEND_AGAIN}`;
    if (isPublic && isLink(now.url)) {
      record(now);
      return null;
    }
  }
  const v = getVersion(db, piece, version)!;
  const done = await iasp.live.publish(sent, now.updated_at, replacing ? { version: v, notFor: formerTargets(db, piece, v) } : null);
  if ("problem" in done) return done.problem;
  record(done.answer);
  return null;
}
