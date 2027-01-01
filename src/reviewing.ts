import type http from "node:http";
import { readForm } from "./body.js";
import { creditWaiting, type Waiting, waitingCredits } from "./crediting.js";
import type { DB } from "./db.js";
import { publishToGhost } from "./ghost.js";
import { type Html, html } from "./html.js";
import type { Iasp } from "./iasp.js";
import { address, heading, NOT_FOUND, type Page, page, problem, textarea, versionLink, when } from "./pages.js";
import { currentVersion, type FullVersion, PIECE_NAME } from "./pieces.js";
import { approvedVersion, decide, listReviews, type Refusal, type Review, stateOf } from "./reviews.js";
import type { Provenance } from "./provenance.js";
import { inTurn, send } from "./sending.js";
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

/** Why the draft in Ghost can't be approved, or null when it is still the one that was sent. */
async function changedInGhost(iasp: Iasp, review: Review): Promise<string | null> {
  if (!review.ghost) return null;
  const got = await iasp.post(review.ghost.id);
  if ("problem" in got) return `Whether the draft in Ghost is still the one that was sent can't be checked. ${got.problem}`;
  if (got.answer.outcome === "not in Ghost") return "The draft isn't in Ghost any more. Send the piece again.";
  if (review.ghost.replaces) return got.answer.updated_at === review.ghost.replaces.updated_at ? null : "The post was changed in Ghost after this version was sent. Look at it there, and send the piece again.";
  if (!got.answer.body_sha256) return "Whether the draft in Ghost is still the one that was sent can't be checked: iasp-mcp gave no fingerprint of its text. Look at the draft in Ghost.";
  if (got.answer.body_sha256 !== review.ghost.rendered_sha256) return "Someone edited the text in Ghost after it was sent. Put that edit into the source and send it again, or else it is lost.";
  return null;
}

function reviewView(db: DB, piece: string, v: FullVersion, reviews: Review[], waiting: Waiting[], ghostDrafts: boolean, canPublish: boolean, note: string): Html {
  const state = stateOf(v.version, reviews);
  const latest = reviews.find((r) => r.version === v.version) ?? null;
  const approved = approvedVersion(reviews);
  const known = reviews.find((r) => r.ghost)?.ghost ?? null;
  const said: Record<typeof state, Html> = {
    draft: html`This version hasn't been sent for review.`,
    "changed since approval": html`This version hasn't been sent for review. The approved one is ${approved && versionLink(db, piece, approved)}.`,
    "in review": html`This version waits for a decision. ${latest && html`${latest.sent_by} sent it, ${when(latest.sent_at)}.`}`,
    "changes requested": html`${latest?.decided_by} asked for changes, ${latest?.decided_at && when(latest.decided_at)}. They go into a new version.`,
    approved: html`${latest?.decided_by} approved this version, ${latest?.decided_at && when(latest.decided_at)}. Next comes <a href="${address(piece, "publishing")}">publishing it</a>.`,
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
  html`${
    draft.replaces
      ? html`<p>This version isn't in Ghost yet, because <a href="${draft.preview_url}" target="_blank" rel="noreferrer">the post</a> is public. Read it in its <a href="${address(piece, "", { version: v.version })}">preview</a>. Publishing it replaces the post's text.</p>
${draft.details && html`<table><tbody><tr><th>Its title</th><td>${draft.details.title}</td></tr><tr><th>Its excerpt</th><td>${draft.details.excerpt ?? "None"}</td></tr><tr><th>Its tags</th><td>${draft.details.tags.join(", ") || "None"}</td></tr></tbody></table>`}`
      : html`<p><a href="${draft.preview_url}" target="_blank" rel="noreferrer">See the draft on the site</a> · <a href="${draft.editor_url}" target="_blank" rel="noreferrer">Open it in Ghost</a></p>`
  }
${draft.warnings.length > 0 && html`<p>iasp-mcp said of it:</p><ul>${draft.warnings.map((w) => html`<li>${w}</li>`)}</ul>`}`
}
${
  state === "in review" &&
  latest &&
  html`<form method="post"><input type="hidden" name="review" value="${latest.id}">
<p>${canPublish && draft && html`<button name="do" value="approve-publish">Approve and publish version ${v.number}</button> `}<button name="do" value="approve">${canPublish && draft ? "Approve only" : `Approve version ${v.number}`}</button>${canPublish && draft && html` <span class="quiet">Readers see it at once in Ghost. No email is sent.</span>`}</p>
<p>Or say what should change:</p>
${textarea(`name="note" class="short" maxlength="${MAX_NOTE}"`, "What should change", note)}
<p><button name="do" value="changes">Ask for changes</button></p></form>`
}
<form method="post"><input type="hidden" name="version" value="${v.version}">
${ghostDrafts && !known && v.for && html`<p><label>If it has a post in Ghost already, that post's id: <input name="post" maxlength="50" pattern="[0-9a-f]{24}"></label> <span class="quiet">Leave it empty to make a new draft.</span></p>`}
<p><button name="do" value="send">${latest ? "Send again" : `Send version ${v.number} for review`}</button>${ghostDrafts && html` <span class="quiet">${!known ? "This makes a draft in Ghost." : canPublish ? "If its Ghost post is a draft, this replaces the text there. A public one stays as it is." : "This replaces the text of its Ghost draft."} Nothing is published.</span>`}</p></form>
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
${reviewView(db, piece, v, listReviews(db, piece), waitingCredits(db, piece), ghostDrafts, iasp.live !== undefined, note)}`;
    return { status, body: page(site, person, titleOf(v.source) ?? piece, body) };
  };
  if (req.method !== "POST") return answer(200, null);

  const sent = await readForm(req, MAX_FORM);
  const done: Page = { status: 303, body: "", location: address(piece, "review") };
  const what = sent.get("do");
  if (what === "send") {
    const trouble = await inTurn(piece, () => send(db, iasp, ghostDrafts, piece, sent.get("version") ?? "", { name: person, kind: "person" }, (sent.get("post") ?? "").trim()));
    return trouble === null ? done : answer(409, trouble);
  }
  if (what === "credit") {
    const trouble = await inTurn(piece, () => creditWaiting(db, provenance, piece, person));
    return trouble === null ? done : answer(409, `The credit isn't recorded. ${trouble}`);
  }
  const approving = what === "approve" || what === "approve-publish";
  if (!approving && what !== "changes") return answer(400, "The form didn't say what to do.");

  const note = (sent.get("note") ?? "").replace(/\r\n?/g, "\n").trim();
  const id = Number(sent.get("review"));
  if (what === "changes") {
    if (!note) return answer(400, "Say what should change.");
    if (note.length > MAX_NOTE) return answer(400, `The note has ${note.length} characters, and ${MAX_NOTE} is the most it can have.`, note);
  }
  return inTurn(piece, async () => {
    if (approving) {
      const [latest] = listReviews(db, piece);
      const trouble = latest?.id === id && !latest.decision ? await changedInGhost(iasp, latest) : null;
      if (trouble) return answer(409, `It isn't approved. ${trouble}`, note);
    }
    const refusal = decide(db, piece, id, approving ? "approved" : "changes", approving ? null : note, person);
    if (refusal) return answer(409, `Nothing was recorded. ${REFUSALS[refusal]}`, note);
    if (what !== "approve-publish") return done;
    const trouble = await publishToGhost(db, iasp, piece, listReviews(db, piece)[0].version, person);
    return trouble === null ? { ...done, location: address(piece, "publishing") } : answer(409, `It is approved, but it isn't published. ${trouble}`);
  });
}
