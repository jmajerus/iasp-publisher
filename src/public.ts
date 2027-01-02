import http from "node:http";
import { isIP } from "node:net";
import type { DB } from "./db.js";
import { html } from "./html.js";
import { getVersion } from "./pieces.js";
import { type Place, placesOf, publishedSomewhere } from "./publications.js";
import { send } from "./server.js";
import type { Settings } from "./settings.js";
import { summaryOf, titleOf } from "./title.js";

/**
 * The page for everyone, on a port of its own: which pieces readers can see, and where. It is all that the port
 * answers, so the address that leads there from outside can't reach the app itself.
 */

/** Whether readers anywhere can open it. This page doesn't tell of a wiki on the local network, nor a sign-in that is in an address. */
function isPublic(place: Place): place is Place & { version: string; url: string } {
  if (place.version === null || place.url === null) return false;
  const { hostname, username, password } = new URL(place.url);
  return !username && !password && !hostname.startsWith("[") && !isIP(hostname) && /\.(?!(?:localdomain|localhost|local|lan|home|internal|arpa)\.?$)[^.]+\.?$/.test(hostname);
}

/** A title as a library files it, without the article before it. */
const filed = (title: string) => title.replace(/^\P{L}*(?:an?|the)\s+/iu, "");

/** What is said of a piece is from the version that is public. A later one may have a title that nobody is to see yet. */
function listed(db: DB) {
  return publishedSomewhere(db)
    .flatMap((piece) => {
      const places = placesOf(db, piece, []).filter(isPublic).sort((a, b) => Number(b.main) - Number(a.main));
      if (!places.length) return [];
      const { source } = getVersion(db, piece, places[0].version)!;
      return [{ title: titleOf(source) ?? "Untitled", summary: summaryOf(source), places }];
    })
    .sort((a, b) => filed(a.title).localeCompare(filed(b.title), "en", { numeric: true, ignorePunctuation: true }));
}

function publicPage(db: DB, title: string): string {
  const pieces = listed(db);
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 1.05rem/1.55 system-ui, sans-serif; max-width: 44rem; margin: 0 auto; padding: 1.5rem 1rem 4rem; overflow-wrap: break-word; }
  h1 { line-height: 1.2; margin-bottom: .25rem; }
  ul { list-style: none; padding: 0; }
  li { padding: .9rem 0; border-top: 1px solid #8884; }
  h2 { font-size: 1.15rem; line-height: 1.3; margin: 0; }
  li p { margin: .25rem 0 0; }
  .quiet { opacity: .75; font-size: .9em; }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
${
  pieces.length
    ? html`<p class="quiet">${pieces.length === 1 ? "1 piece" : `${pieces.length} pieces, by title`}. Each link leads to where it is published.</p>
<ul>${pieces.map(({ title: name, summary, places: [main, ...others] }) => html`
<li><h2><a href="${main.url}">${name}</a></h2>${summary && html`
<p>${summary}</p>`}
<p class="quiet">${new URL(main.url).hostname}${others.length > 0 && html`, and on ${others.map((p, i) => html`${i > 0 && ", "}<a href="${p.url}">${p.destination}</a>`)}`}</p></li>`)}
</ul>`
    : html`<p>Nothing is published yet.</p>`
}
</main>
</body>
</html>
`.text;
}

export const createPublicServer = (db: DB, { title }: Pick<Settings, "title">): http.Server =>
  http.createServer({ requestTimeout: 30_000 }, (req, res) => {
    try {
      if (req.url?.split("?")[0] !== "/") send(req, res, 404, "text", "Not found.");
      else if (req.method !== "GET" && req.method !== "HEAD") send(req, res, 405, "text", "Use GET.", { allow: "GET, HEAD" });
      else send(req, res, 200, "html", publicPage(db, title));
    } catch (error) {
      console.error(error);
      send(req, res, 500, "text", "The server failed to answer.");
    }
  });
