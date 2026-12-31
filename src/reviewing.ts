import type http from "node:http";
import { readForm } from "./body.js";
import { creditWaiting, type Waiting, waitingCredits } from "./crediting.js";
import type { DB } from "./db.js";
import { type Html, html } from "./html.js";
import type { Iasp } from "./iasp.js";
import { address, heading, NOT_FOUND, type Page, page, problem, textarea, when } from "./pages.js";
import { currentVersion, formerTargets, type FullVersion, getVersion, PIECE_NAME } from "./pieces.js";
import { approvedVersion, decide, listReviews, otherPieceOf, recordReview, type Refusal, type Review, stateOf } from "./reviews.js";
import type { Provenance } from "./provenance.js";
import type { Settings } from "./settings.js";
import { titleOf } from "./title.js";

/** The page where a person sends a piece for review, and approves it or asks for changes. */

const MAX_FORM = 64 * 1024;
const MAX_NOTE = 5_000;

const REFUSALS: Record<Refusal, string> = {
  "no such review": "There is no such review of this piece.",
  "newer version": "A newer version was saved after this one was sent. Read what changed, and send that one.",
  "sent again": "It was sent again after you opened this page. Look at the newer draft.",
  decided: "Someone has decided about this already.",
};

const versionLink = (db: DB, piece: string, version: string) => html`<a href="${address(piece, "", { version })}">version ${getVersion(db, piece, version)?.number}</a>`;

/**
 * The sends and decisions of one piece wait for one another. Two sends at once would each make a post, and a decision
 * during a send could be about a draft that was just replaced.
 */
const busy = new Map<string, Promise<unknown>>();
async function inTurn<T>(piece: string, act: () => Promise<T>): Promise<T> {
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

/** Sends the version. The answer is why not, or null when it is sent. */
async function send(db: DB, iasp: Iasp, ghostDrafts: boolean, piece: string, version: string, givenPost: string, person: string): Promise<string | null> {
  const v = getVersion(db, piece, version);
  if (!v || currentVersion(db, piece)?.version !== version) return "A newer version was saved after you opened this page. Read what changed, and send that one.";
  if (waitingCredits(db, piece).length) return "It wasn't sent. Its credit doesn't name every agent yet: record the credit first.";
  const sender = { name: person, kind: "person" } as const;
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
  recordReview(db, piece, version, got.answer, sender);
  return null;
}

/** Why the draft in Ghost can't be approved, or null when it is still the one that was sent. */
async function changedInGhost(iasp: Iasp, review: Review): Promise<string | null> {
  if (!review.ghost) return null;
  const got = await iasp.post(review.ghost.id);
  if ("problem" in got) return `Whether the draft in Ghost is still the one that was sent can't be checked. ${got.problem}`;
  if (got.answer.outcome === "not in Ghost") return "The draft isn't in Ghost any more. Send the piece again.";
  if (!got.answer.body_sha256) return "Whether the draft in Ghost is still the one that was sent can't be checked: iasp-mcp gave no fingerprint of its text. Look at the draft in Ghost.";
  if (got.answer.body_sha256 !== review.ghost.rendered_sha256) return "Someone edited the text in Ghost after it was sent. Put that edit into the source and send it again, or else it is lost.";
  return null;
}

function reviewView(db: DB, piece: string, v: FullVersion, reviews: Review[], waiting: Waiting[], ghostDrafts: boolean, note: string): Html {
  const state = stateOf(v.version, reviews);
  const latest = reviews.find((r) => r.version === v.version) ?? null;
  const approved = approvedVersion(reviews);
  const known = reviews.find((r) => r.ghost)?.ghost ?? null;
  const said: Record<typeof state, Html> = {
    draft: html`This version hasn't been sent for review.`,
    "changed since approval": html`This version hasn't been sent for review. The approved one is ${approved && versionLink(db, piece, approved)}.`,
    "in review": html`This version waits for a decision. ${latest && html`${latest.sent_by} sent it, ${when(latest.sent_at)}.`}`,
    "changes requested": html`${latest?.decided_by} asked for changes, ${latest?.decided_at && when(latest.decided_at)}. They go into a new version.`,
    approved: html`${latest?.decided_by} approved this version, ${latest?.decided_at && when(latest.decided_at)}.${latest?.ghost && " Publish it in Ghost."}`,
  };
  const compare = approved && approved !== v.version ? html`<p><a href="${address(piece, "changes", { version: v.version, from: approved })}">What changed since the approved version</a></p>` : null;
  const draft = latest?.ghost;
  return html`<p><strong>${state[0].toUpperCase() + state.slice(1)}.</strong> ${said[state]}</p>
${
  waiting.length > 0 &&
  html`<form method="post"><p>The credit doesn't name every agent yet, because provenance-mcp couldn't be reached when they saved: ${waiting.map((w, i) => html`${i > 0 && ", "}${w.saved_by}, ${versionLink(db, piece, w.version)}`)}. The piece can be sent once it does.</p>
<p><button name="do" value="credit">Record the credit</button> <span class="quiet">This makes a new version, with the same text.</span></p></form>`
}
${latest?.note && html`<blockquote class="note">${latest.note}</blockquote>`}
${compare}
${
  draft &&
  html`<p><a href="${draft.preview_url}" target="_blank" rel="noreferrer">See the draft on the site</a> · <a href="${draft.editor_url}" target="_blank" rel="noreferrer">Open it in Ghost</a></p>
${draft.warnings.length > 0 && html`<p>iasp-mcp said of it:</p><ul>${draft.warnings.map((w) => html`<li>${w}</li>`)}</ul>`}`
}
${
  state === "in review" &&
  latest &&
  html`<form method="post"><input type="hidden" name="review" value="${latest.id}">
<p><button name="do" value="approve">Approve version ${v.number}</button></p>
<p>Or say what should change:</p>
${textarea(`name="note" class="short" maxlength="${MAX_NOTE}"`, "What should change", note)}
<p><button name="do" value="changes">Ask for changes</button></p></form>`
}
<form method="post"><input type="hidden" name="version" value="${v.version}">
${ghostDrafts && !known && v.for && html`<p><label>If it has a post in Ghost already, that post's id: <input name="post" maxlength="50" pattern="[0-9a-f]{24}"></label> <span class="quiet">Leave it empty to make a new draft.</span></p>`}
<p><button name="do" value="send">${latest ? "Send again" : `Send version ${v.number} for review`}</button>${ghostDrafts && html` <span class="quiet">This ${known ? "replaces the text of its Ghost draft" : "makes a draft in Ghost"}. Nothing is published.</span>`}</p></form>
${
  reviews.length > 0 &&
  html`<h2>Reviews</h2>
<table><thead><tr><th>Version</th><th>Sent</th><th>Decision</th></tr></thead>
<tbody>${reviews.map((r) => html`<tr><td>${versionLink(db, piece, r.version)}</td><td>${when(r.sent_at)}<br><span class="quiet">${r.sent_by}</span></td><td>${r.decided_at && html`${r.decision === "approved" ? "Approved" : "Changes requested"}, ${when(r.decided_at)}<br><span class="quiet">${r.decided_by}</span>${r.note && html`<br>${r.note}`}`}</td></tr>`)}</tbody></table>`
}`;
}

/** `/pieces/<name>/review`; null for any other address. */
export async function reviewPage(db: DB, { site, ghostDrafts }: Pick<Settings, "site" | "ghostDrafts">, person: string, iasp: Iasp, provenance: Provenance | null, req: http.IncomingMessage, url: URL): Promise<Page | null> {
  const piece = /^\/pieces\/([^/]+)\/review$/.exec(url.pathname)?.[1];
  if (!piece) return null;
  if (!PIECE_NAME.test(piece) || !currentVersion(db, piece)) return { status: 404, body: page(site, person, NOT_FOUND.title, NOT_FOUND.body) };

  const answer = (status: number, trouble: string | null, note = ""): Page => {
    const v = currentVersion(db, piece)!;
    const body = html`${heading(piece, v, v.version, "review")}
${trouble !== null && problem(trouble)}
${reviewView(db, piece, v, listReviews(db, piece), waitingCredits(db, piece), ghostDrafts, note)}`;
    return { status, body: page(site, person, titleOf(v.source) ?? piece, body) };
  };
  if (req.method !== "POST") return answer(200, null);

  const sent = await readForm(req, MAX_FORM);
  const done: Page = { status: 303, body: "", location: address(piece, "review") };
  const what = sent.get("do");
  if (what === "send") {
    const trouble = await inTurn(piece, () => send(db, iasp, ghostDrafts, piece, sent.get("version") ?? "", (sent.get("post") ?? "").trim(), person));
    return trouble === null ? done : answer(409, trouble);
  }
  if (what === "credit") {
    const trouble = await inTurn(piece, () => creditWaiting(db, provenance, piece, person));
    return trouble === null ? done : answer(409, `The credit isn't recorded. ${trouble}`);
  }
  if (what !== "approve" && what !== "changes") return answer(400, "The form didn't say what to do.");

  const note = (sent.get("note") ?? "").replace(/\r\n?/g, "\n").trim();
  const id = Number(sent.get("review"));
  if (what === "changes") {
    if (!note) return answer(400, "Say what should change.");
    if (note.length > MAX_NOTE) return answer(400, `The note has ${note.length} characters, and ${MAX_NOTE} is the most it can have.`, note);
  }
  return inTurn(piece, async () => {
    if (what === "approve") {
      const [latest] = listReviews(db, piece);
      const trouble = latest?.id === id && !latest.decision ? await changedInGhost(iasp, latest) : null;
      if (trouble) return answer(409, `It isn't approved. ${trouble}`, note);
    }
    const refusal = decide(db, piece, id, what === "approve" ? "approved" : "changes", what === "changes" ? note : null, person);
    return refusal ? answer(409, `Nothing was recorded. ${REFUSALS[refusal]}`, note) : done;
  });
}
