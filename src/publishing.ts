import { readFileSync } from "node:fs";
import type http from "node:http";
import { readForm } from "./body.js";
import type { DB } from "./db.js";
import { publishToGhost, recordGhost } from "./ghost.js";
import { type Html, html } from "./html.js";
import { type Iasp, isLink } from "./iasp.js";
import { address, heading, NOT_FOUND, type Page, page, previewOf, problem, versionLink, when } from "./pages.js";
import { currentVersion, type FullVersion, getVersion, PIECE_NAME } from "./pieces.js";
import { chooseMain, GHOST, listPublications, type Place, placesOf, recordPublication, wasApproved } from "./publications.js";
import { approvedVersion, listReviews } from "./reviews.js";
import { inTurn } from "./sending.js";
import { destinationsOf, type Settings } from "./settings.js";
import { titleOf } from "./title.js";

/** The page where a person records where a piece is public, and the one with the finished text to publish by hand. */

const MAX_FORM = 16 * 1024;
const MAX_URL = 2_000;

export const FINISHED_SCRIPT_PATH = "/scripts/finished.js";
export const finishedScript = () => readFileSync(new URL("../assets/finished.js", import.meta.url), "utf8");

const STATES: Record<Place["state"], string> = { "not published": "Not published", current: "Up to date", behind: "Behind", "not approved": "Published without approval" };

const hidden = (fields: Record<string, string | number | null>) => Object.entries(fields).map(([name, value]) => html`<input type="hidden" name="${name}" value="${value}">`);

function placeView(db: DB, piece: string, p: Place, approved: FullVersion | null, inSettings: boolean, canPublish: boolean): Html {
  const ghost = p.destination === GHOST;
  const seen = hidden({ to: p.destination, seen: p.record });
  const record = p.state === "current" ? "Correct the address" : p.state === "not published" ? `Record version ${approved?.number} as published` : `Record that version ${approved?.number} is there now`;
  return html`<h2>${p.destination}</h2>
<p><strong>${STATES[p.state]}.</strong> ${p.version !== null && html`It has ${versionLink(db, piece, p.version)}, at <a href="${p.url}" target="_blank" rel="noreferrer">${p.url}</a>. <span class="quiet">${p.recorded_by} recorded it, ${when(p.recorded_at!)}.</span>`}</p>
${p.state === "behind" && approved && html`<p><a href="${address(piece, "changes", { version: approved.version, from: p.version! })}">What changed since in the approved version</a></p>`}
${p.changed.length > 0 && problem(`This was changed in Ghost after it was sent: ${p.changed.join(", ")}.`)}
${p.unchecked.length > 0 && problem(`Whether this was changed in Ghost after it was sent isn't known: ${p.unchecked.join(", ")}. Look at the post.`)}
${p.version !== null && (p.main ? html`<p>This is the piece's main address.</p>` : html`<form method="post">${seen}<p><button name="do" value="main">Make this the main address</button></p></form>`)}
${
  !inSettings
    ? problem("This place isn't in the site's settings any more.")
    : ghost
      ? html`${
          canPublish && approved && p.state !== "current" && html`<form method="post">${hidden({ version: approved.version })}<p><button name="do" value="to-ghost">${p.version === null ? `Publish version ${approved.number}` : `Update the post to version ${approved.number}`}</button> <span class="quiet">Readers see it at once. No email is sent.</span></p></form>`
        }
<form method="post"><p>${canPublish ? "If you published, changed or unpublished the post in Ghost itself:" : "Publish, update or unpublish the post in Ghost. Then:"} <button name="do" value="ghost">Record what Ghost has</button></p></form>`
      : approved &&
        html`<form method="post">${seen}${hidden({ version: approved.version })}
<p>${p.state !== "current" && html`<a href="${address(piece, "publishing/text", { version: approved.version })}">Copy the finished text of version ${approved.number}</a> and publish it there. Then give its address:<br>`}
<label>Its address <input type="url" name="url" value="${p.url}" maxlength="${MAX_URL}" size="50" required placeholder="https://"></label> <button name="do" value="publish">${record}</button></p></form>`
}
${p.version !== null && !(ghost && inSettings) && html`<form method="post">${seen}<p><button name="do" value="down">Record that it was taken down</button></p></form>`}`;
}

function publishingView(db: DB, piece: string, v: FullVersion, destinations: string[], canPublish: boolean): Html {
  const reviews = listReviews(db, piece);
  const places = placesOf(db, piece, destinations, reviews);
  const version = approvedVersion(reviews);
  const approved = version === null ? null : getVersion(db, piece, version);
  const records = listPublications(db, piece).reverse();
  return html`<p>${
    approved
      ? html`The approved version is ${versionLink(db, piece, approved.version)}.${approved.version !== v.version && html` The current one, version ${v.number}, isn't approved: see its <a href="${address(piece, "review")}">review</a>.`}`
      : html`No version is approved yet, and only an approved one should be published. See its <a href="${address(piece, "review")}">review</a>.`
  }</p>
${places.length === 0 && html`<p>This site has no places to publish to. Its settings name them: <code>GHOST_DRAFTS</code> and <code>PUBLISHER_BY_HAND</code>.</p>`}
${places.map((p) => placeView(db, piece, p, approved, destinations.includes(p.destination), canPublish))}
${
  records.length > 0 &&
  html`<h2>What was recorded</h2>
<table><thead><tr><th>Place</th><th>What</th><th>Recorded</th></tr></thead>
<tbody>${records.map((r) => html`<tr><td>${r.destination}</td><td>${r.version === null ? "Taken down" : html`${versionLink(db, piece, r.version)}<br><span class="unspaced">${r.url}</span>${r.changed.length > 0 && html`<br>Changed there: ${r.changed.join(", ")}`}${r.unchecked.length > 0 && html`<br>Not compared: ${r.unchecked.join(", ")}`}`}</td><td>${when(r.recorded_at)}<br><span class="quiet">${r.recorded_by}</span></td></tr>`)}</tbody></table>`
}`;
}

async function textView(iasp: Iasp, piece: string, v: FullVersion, main: Place | undefined): Promise<Html> {
  return html`<p class="quiet"><a href="${address(piece, "publishing")}">Back to publishing</a></p>
<h2>The finished text of version ${v.number}</h2>
${main && html`<p>The piece's main address is ${main.url}, on ${main.destination}. Where another place has a setting for a post's original (canonical) address, give it this one.</p>`}
<div id="copying" hidden>
<table><tbody id="fields"></tbody></table>
<p><button type="button" id="copy">Copy the text</button> <span id="copied" role="status"></span></p>
<ul id="notes"></ul>
<p class="quiet">Below is what is copied. The title and subtitle are left out, because most places have fields of their own for them. Boxes become quotations under their name, and links between notes and text become plain text.</p>
</div>
${await previewOf(iasp, v.source, v, address(piece, "", { version: v.version }))}`;
}

/** `/pieces/<name>/publishing` and `/pieces/<name>/publishing/text`; null for any other address. */
export async function publishingPage(db: DB, settings: Pick<Settings, "site" | "ghostDrafts" | "byHand">, person: string, iasp: Iasp, req: http.IncomingMessage, url: URL): Promise<Page | null> {
  const { site } = settings;
  const [, piece, text] = /^\/pieces\/([^/]+)\/publishing(\/text)?$/.exec(url.pathname) ?? [];
  if (!piece || (text && req.method === "POST")) return null;
  const current = PIECE_NAME.test(piece) ? currentVersion(db, piece) : null;
  const notFound: Page = { status: 404, body: page(site, person, NOT_FOUND.title, NOT_FOUND.body) };
  if (!current) return notFound;
  const destinations = destinationsOf(settings);
  const title = titleOf(current.source) ?? piece;

  if (text) {
    const reviews = listReviews(db, piece);
    const wanted = url.searchParams.get("version") ?? approvedVersion(reviews);
    const v = wanted !== null && wasApproved(reviews, wanted) ? getVersion(db, piece, wanted) : null;
    if (!v) return notFound;
    const main = placesOf(db, piece, destinations, reviews).find((p) => p.main);
    return { status: 200, body: page(site, person, titleOf(v.source) ?? piece, html`<h1>${titleOf(v.source) ?? piece}</h1>
${await textView(iasp, piece, v, main)}`, FINISHED_SCRIPT_PATH) };
  }

  const answer = (status: number, trouble: string | null): Page => {
    const v = currentVersion(db, piece)!;
    return { status, body: page(site, person, title, html`${heading(piece, v, v.version, "publishing")}
${trouble !== null && problem(trouble)}
${publishingView(db, piece, v, destinations, iasp.live !== undefined)}`) };
  };
  if (req.method !== "POST") return answer(200, null);

  const sent = await readForm(req, MAX_FORM);
  const done: Page = { status: 303, body: "", location: address(piece, "publishing") };
  const to = sent.get("to") ?? "";
  const seen = Number(sent.get("seen")) || null;
  const changed = "Nothing was recorded. Someone recorded something about this place after you opened the page: see what is there now.";
  switch (sent.get("do")) {
    case "ghost": {
      if (!destinations.includes(GHOST)) return answer(400, "This site doesn't use Ghost.");
      // A send at the same time could replace what was read.
      const trouble = await inTurn(piece, () => recordGhost(db, iasp, piece, person));
      return trouble === null ? done : answer(409, trouble);
    }
    case "to-ghost": {
      if (!destinations.includes(GHOST)) return answer(400, "This site doesn't use Ghost.");
      const trouble = await inTurn(piece, () => publishToGhost(db, iasp, piece, sent.get("version") ?? "", person));
      return trouble === null ? done : answer(409, `It isn't published. ${trouble}`);
    }
    case "publish": {
      if (!settings.byHand.includes(to)) return answer(400, "Nothing was recorded. There is no such place to publish by hand.");
      const version = sent.get("version") ?? "";
      if (!wasApproved(listReviews(db, piece), version)) return answer(409, "Nothing was recorded. That version isn't approved.");
      const given = (sent.get("url") ?? "").trim();
      if (given.length > MAX_URL || !isLink(given)) return answer(400, "Nothing was recorded. Give the address where readers find it, starting with https://.");
      return recordPublication(db, piece, to, { version, url: new URL(given).href }, person, seen) ? done : answer(409, changed);
    }
    case "down":
      if (to === GHOST && destinations.includes(GHOST)) return answer(400, "Nothing was recorded. Unpublish the post in Ghost, then record what Ghost has.");
      if (!placesOf(db, piece, []).some((p) => p.destination === to)) return answer(409, "Nothing was recorded. It isn't published there.");
      return recordPublication(db, piece, to, null, person, seen) ? done : answer(409, changed);
    case "main":
      return chooseMain(db, piece, to, person) ? done : answer(409, "Nothing was recorded. It isn't published there.");
    default:
      return answer(400, "The form didn't say what to do.");
  }
}
