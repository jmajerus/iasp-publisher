import { waitingCredits } from "./crediting.js";
import type { DB } from "./db.js";
import { changedInPost, sinceLastWritten, standingIn } from "./ghost.js";
import type { GhostPost, Iasp, Issue, Outcome } from "./iasp.js";
import { currentVersion, formerTargets, type FullVersion, getVersion, type Saver, type Target } from "./pieces.js";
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
 * Why a post can't take this piece's text, or null when it can. A wrong id would replace another draft. iasp-mcp tags a
 * post with what its essay is for, so the post has to be tagged with this piece's target, and no other piece here may
 * have a claim to it.
 */
export function notItsPost(db: DB, piece: string, target: FullVersion["for"], id: string, post: GhostPost): string | null {
  if (!target) return "A piece that isn't for anything can't take over a post, as nothing shows that the post is its own.";
  const its = `the ${target.kind} '${target.id}'`;
  const tagged = post.for;
  if (!Array.isArray(tagged)) return "Whether that post is this piece's can't be checked: iasp-mcp is older than this app needs.";
  if (!tagged.some((t) => t.kind === target.kind && t.id === target.id)) return `The post with the id ${id} isn't this piece's: it isn't tagged for ${its}.`;
  const other = otherPieceOf(db, piece, id, target);
  return other && `The post with the id ${id} may be of the piece '${other}', which was sent to it or was for ${its} before. If it isn't needed, delete it in Ghost, or else take off its tag for ${its}. Then send this piece without an id.`;
}

/** The same for the post that a person named, which has to be there. */
async function notTheNamedPost(db: DB, iasp: Iasp, piece: string, target: FullVersion["for"], id: string): Promise<string | null> {
  const got = await iasp.post(id);
  if ("problem" in got) return `Whether that post is this piece's can't be checked. ${got.problem}`;
  return got.answer.outcome === "not in Ghost" ? `Ghost has no post with the id ${id}.` : notItsPost(db, piece, target, id, got.answer);
}

/** What publishing the version in place of a public post would write, with what a person should know before they approve it. */
async function plan(db: DB, iasp: Iasp, piece: string, v: FullVersion, post: string, notFor: Target[], now: GhostPost): Promise<Outcome<GhostDraft>> {
  const there = standingIn(db, piece, now, listReviews(db, piece), post);
  const shown = there && { version: getVersion(db, piece, there.version)!, rendered_sha256: there.ghost.rendered_sha256 };
  const got = await iasp.live!.prepare(v, post, notFor, shown);
  if ("problem" in got) return got;
  const { draft, elsewhere } = got.answer;
  // Of what someone changed in Ghost, only what this version would write over.
  const lost = there ? there.changed.filter((c) => c === "text" || changedInPost(now, draft).changed.includes(c)) : ["text"];
  const notes = [
    ...(lost.length ? [`${there ? "Someone changed this in Ghost after it was sent" : "This wasn't sent from here"}: ${lost.join(", ")}. Publishing this version replaces it.`] : []),
    ...(elsewhere ? [`The post's words also change where the source didn't, because of the renderer or of a cited record. The first place: “${elsewhere.before}” becomes “${elsewhere.after}”.`] : []),
  ];
  return { answer: { ...draft, warnings: [...notes, ...draft.warnings] } };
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
  const notFor = formerTargets(db, piece, v);
  const named = known === null && givenPost ? givenPost : null;
  const trouble = named && (await notTheNamedPost(db, iasp, piece, v.for, named));
  if (trouble) return `It wasn't sent. ${trouble}`;
  const post = known ?? named;
  const now = post !== null && iasp.live ? await iasp.post(post) : null;
  if (now && "problem" in now) return `It wasn't sent. ${now.problem}`;
  const live = post !== null && now?.answer.status === "published";
  const got = live ? await plan(db, iasp, piece, v, post, notFor, now.answer) : await iasp.saveDraft(v, post, notFor);
  if ("problem" in got) return `It wasn't sent. ${got.problem}`;
  const draft = got.answer;
  db.transaction(() => {
    recordReview(db, piece, version, draft, sender);
    // That saved to a draft, which iasp-mcp does to no other post. So someone unpublished the post since it was recorded as public.
    if (!live && placesOf(db, piece, []).some((p) => p.destination === GHOST)) recordPublication(db, piece, GHOST, null, sender.name);
  }).immediate();
  return null;
}

/** Why an agent's save may not replace the draft, or null when it may: what someone changed in Ghost would be lost. */
async function editedInGhost(db: DB, iasp: Iasp, piece: string, post: string): Promise<string | null> {
  const got = await iasp.post(post);
  if ("problem" in got) return `Whether someone edited the draft in Ghost can't be checked. ${got.problem}`;
  if (got.answer.outcome === "not in Ghost") return null;
  const there = sinceLastWritten(db, piece, got.answer, listReviews(db, piece), post);
  const { changed, unchecked } = there ?? { changed: ["text"], unchecked: [] };
  const ask = "Ask a person to look: they can put the edit into the source, or send the piece themselves from its review page.";
  if (unchecked.length) return `Whether someone edited the draft in Ghost can't be checked: its ${unchecked.join(", ")} aren't known. ${ask}`;
  return changed.length ? `Someone may have edited the draft in Ghost since it was sent (${changed.join(", ")}), and sending could replace that. ${ask}` : null;
}

export type AgentSend =
  /** `preview_url` is the Ghost draft's. It is null on a site that makes none, and for a public post, which isn't changed yet. `issues` are for the agent to weigh: none is an error. */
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
    const trouble = (last && (await editedInGhost(db, iasp, piece, last.id))) ?? (await send(db, iasp, ghostDrafts, piece, version, { name, kind: "agent" }));
    if (trouble !== null) return { result: "not-sent", reason: trouble };
    const draft = listReviews(db, piece)[0].ghost;
    return { result: "sent", version, preview_url: draft && !draft.replaces ? draft.preview_url : null, issues, warnings: [...new Set([...warnings.map(String), ...(draft?.warnings ?? [])])] };
  });
