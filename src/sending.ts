import { waitingCredits } from "./crediting.js";
import type { DB } from "./db.js";
import { ghostDetails, type GhostPost, type Iasp, type Issue } from "./iasp.js";
import { currentVersion, formerTargets, type FullVersion, getVersion, type Saver } from "./pieces.js";
import { GHOST, placesOf, recordPublication } from "./publications.js";
import { type GhostDraft, listReviews, otherPieceOf, recordReview, requestedChanges, stateOf } from "./reviews.js";

/** Sending a piece for review, by a person on the review page or by an agent. Deciding is only in reviewing.ts. */

/**
 * The sends and decisions of one piece wait for one another. Two sends at once would each make a post, and a decision
 * during a send could be about a draft that was just replaced.
 */
const busy = new Map<string, Promise<unknown>>();
export async function inTurn<T>(piece: string, act: () => Promise<T>): Promise<T> {
  const mine = (busy.get(piece) ?? Promise.resolve()).then(act);
  const done = mine.catch(() => {});
  busy.set(piece, done);
  try {
    return await mine;
  } finally {
    if (busy.get(piece) === done) busy.delete(piece);
  }
}

/**
 * Why the post that a person named can't take this piece's text, or null when it can. A wrong id would replace another
 * draft. iasp-mcp tags a post with what its essay is for, so the post has to have the tag of this piece's target, and no
 * other piece here may have a claim to it.
 */
async function notItsPost(db: DB, iasp: Iasp, piece: string, target: FullVersion["for"], id: string): Promise<string | null> {
  if (!target) return "A piece that isn't for anything can't take over a post, as nothing shows that the post is its own.";
  const got = await iasp.post(id);
  if ("problem" in got) return `Whether that post is this piece's can't be checked. ${got.problem}`;
  if (got.answer.outcome === "not in Ghost") return `Ghost has no post with the id ${id}.`;
  const tag = `#cc-${target.kind}-${target.id}`;
  const { tags } = got.answer;
  if (!Array.isArray(tags) || !tags.some((t) => t?.name === tag)) return `The post with the id ${id} isn't this piece's: it doesn't have the tag ${tag}.`;
  const other = otherPieceOf(db, piece, id, target);
  return other && `The post with the id ${id} may be of the piece '${other}', which was sent to it or was for the ${target.kind} '${target.id}' before. If it isn't needed, delete it in Ghost, or else take the tag ${tag} off it. Then send this piece without an id.`;
}

/** Sends the version, inside `inTurn`. `givenPost` is a Ghost post that a person named. The answer is why not, or null when it is sent. */
export async function send(db: DB, iasp: Iasp, ghostDrafts: boolean, piece: string, version: string, sender: Saver, givenPost = ""): Promise<string | null> {
  const v = getVersion(db, piece, version);
  if (!v || currentVersion(db, piece)?.version !== version) return "A newer version was saved since. Read what changed, and send that one.";
  if (waitingCredits(db, piece).length) return "It wasn't sent. Its credit doesn't name every agent yet: record the credit first.";
  if (!ghostDrafts) {
    recordReview(db, piece, version, null, sender);
    return null;
  }
  const known = listReviews(db, piece).find((r) => r.ghost)?.ghost?.id ?? null;
  const notFor = formerTargets(db, piece); // of this version: a newer one may be saved while Ghost is asked
  const named = known === null && givenPost ? givenPost : null;
  const trouble = named && (await notItsPost(db, iasp, piece, v.for, named));
  if (trouble) return `It wasn't sent. ${trouble}`;
  const got = await iasp.saveDraft(v, known ?? named, notFor);
  if ("problem" in got) return `It wasn't sent. ${got.problem}`;
  const draft = got.answer;
  db.transaction(() => {
    recordReview(db, piece, version, draft, sender);
    // iasp-mcp saves to a draft only, so someone unpublished the post since it was recorded as public.
    if (placesOf(db, piece, []).some((p) => p.destination === GHOST)) recordPublication(db, piece, GHOST, null, sender.name);
  }).immediate();
  return null;
}

const DETAILS = ["title", "excerpt", "tags"] as const;

/** What someone changed in Ghost after a version was sent there, by what a save writes; and what of that can't be compared. */
export function changedInPost(now: GhostPost, sent: GhostDraft): { changed: string[]; unchecked: string[] } {
  const [is, was] = [ghostDetails(now), sent.details];
  const changed: string[] = now.body_sha256 === sent.rendered_sha256 ? [] : ["text"];
  if (!is || !was) return { changed, unchecked: [...DETAILS] };
  return { changed: [...changed, ...DETAILS.filter((k) => JSON.stringify(is[k]) !== JSON.stringify(was[k]))], unchecked: [] };
}

/** Why an agent's save may not replace the draft, or null when it may: what someone changed in Ghost would be lost. */
async function editedInGhost(iasp: Iasp, draft: GhostDraft): Promise<string | null> {
  const got = await iasp.post(draft.id);
  if ("problem" in got) return `Whether someone edited the draft in Ghost can't be checked. ${got.problem}`;
  if (got.answer.outcome === "not in Ghost") return null;
  const { changed, unchecked } = changedInPost(got.answer, draft);
  const ask = "Ask a person to look: they can put the edit into the source, or send the piece themselves from its review page.";
  if (unchecked.length) return `Whether someone edited the draft in Ghost can't be checked: its ${unchecked.join(", ")} aren't known. ${ask}`;
  return changed.length ? `Someone may have edited the draft in Ghost since it was sent (${changed.join(", ")}), and sending could replace that. ${ask}` : null;
}

export type AgentSend =
  /** `preview_url` is the Ghost draft's, or null on a site that makes none. `issues` are for the agent to weigh: none is an error. */
  | { result: "sent"; version: string; preview_url: string | null; issues: Issue[]; warnings: string[] }
  /** Someone sent this version already, and it waits for a person. Nothing was sent again. */
  | { result: "in-review"; version: string }
  | { result: "approved"; version: string }
  /** It isn't the current version. */
  | { result: "stale"; current_version: string }
  /** A person asked for changes in this very version. */
  | { result: "changes-requested"; changes_requested: ReturnType<typeof requestedChanges> }
  /** The checks found errors, which are among `issues`. A person can still send it. */
  | { result: "errors"; issues: Issue[] }
  | { result: "not-sent"; reason: string };

/**
 * What an agent may send is narrower than what a person may, so that it never replaces a draft while a person reads it,
 * nor a person's own edit of it, nor sends back what they turned down.
 */
export const sendForAgent = (db: DB, iasp: Iasp, ghostDrafts: boolean, piece: string, version: string, name: string): Promise<AgentSend> =>
  inTurn(piece, async (): Promise<AgentSend> => {
    const v = currentVersion(db, piece)!;
    if (v.version !== version) return { result: "stale", current_version: v.version };
    const reviews = listReviews(db, piece);
    const state = stateOf(version, reviews);
    if (state === "in review") return { result: "in-review", version };
    if (state === "approved") return { result: "approved", version };
    if (state === "changes requested") return { result: "changes-requested", changes_requested: requestedChanges(reviews) };
    if (waitingCredits(db, piece).length) {
      return { result: "not-sent", reason: "The credit doesn't name every agent yet, because provenance-mcp couldn't be reached when one saved. A person can have it recorded on the piece's review page." };
    }
    const checked = await iasp.preview(v.source, v);
    if ("problem" in checked) return { result: "not-sent", reason: `The piece can't be checked. ${checked.problem}` };
    const { issues, warnings } = checked.answer;
    if (issues.some((i) => i.severity === "error")) return { result: "errors", issues };
    const last = ghostDrafts ? reviews.find((r) => r.ghost)?.ghost : null;
    const trouble = (last && (await editedInGhost(iasp, last))) ?? (await send(db, iasp, ghostDrafts, piece, version, { name, kind: "agent" }));
    if (trouble !== null) return { result: "not-sent", reason: trouble };
    const draft = listReviews(db, piece)[0].ghost;
    return { result: "sent", version, preview_url: draft?.preview_url ?? null, issues, warnings: [...new Set([...warnings.map(String), ...(draft?.warnings ?? [])])] };
  });
