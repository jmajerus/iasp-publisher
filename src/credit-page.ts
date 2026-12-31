import type http from "node:http";
import { BadRequest, readForm, readJsonForm } from "./body.js";
import { waitingCredits } from "./crediting.js";
import type { DB } from "./db.js";
import { type Html, html } from "./html.js";
import { address, creditText, heading, NOT_FOUND, type Page, page, problem } from "./pages.js";
import { currentVersion, type Details, type FullVersion, getVersion, PIECE_NAME, savePiece, SaveError } from "./pieces.js";
import { type Provenance, PROVENANCE_ELEMENT_PATH } from "./provenance.js";
import type { Settings } from "./settings.js";
import { titleOf } from "./title.js";

/** The page where a person changes who is credited, with provenance-mcp's `<provenance-editor>`. */

const MAX_FORM = 512 * 1024;
/** Where the element asks what an edit would come to. */
export const CREDIT_PREVIEW_PATH = "/credit/preview";
const UNAVAILABLE = "provenance-mcp can't be reached right now, so the credit can't be changed.";

/** The element's question, with the name to credit "you" by added. The browser never says who that is. */
export async function creditPreview(provenance: Provenance | null, person: string, req: http.IncomingMessage): Promise<{ status: number; body: object }> {
  const asked = (await readJsonForm(req, MAX_FORM)) as { provenance?: unknown; fields?: unknown } | null;
  const got = await provenance?.edit(asked?.provenance ?? null, asked?.fields ?? {}, person);
  // The element takes 503 for no answer, and lets the person go on.
  return got ?? { status: 503, body: { error: UNAVAILABLE } };
}

function editor(v: FullVersion, waiting: boolean, piece: string): Html {
  return html`${waiting && html`<p>An agent that saved this isn't in the credit yet. <a href="${address(piece, "review")}">Record it</a> first, or it is added to what you set here.</p>`}
<form method="post"><input type="hidden" name="base_version" value="${v.version}">
<provenance-editor name="fields" endpoint="${CREDIT_PREVIEW_PATH}" provenance="${JSON.stringify(v.credit)}" unavailable-message="${UNAVAILABLE}">
<div slot="unavailable"><p class="unloaded" role="status">The editor hasn't loaded. If this message stays, provenance-mcp can't be reached right now and the credit can't be changed.</p><p>The credit as it is:</p><pre>${creditText(v.credit) ?? "Nobody is credited."}</pre></div>
</provenance-editor>
<p><button>Save the credit</button> <span class="quiet">This makes a new version, with the same text. It has to be sent for review again.</span></p></form>`;
}

/** `/pieces/<name>/credit`; null for any other address. */
export async function creditPage(db: DB, { site }: Pick<Settings, "site">, person: string, provenance: Provenance | null, req: http.IncomingMessage, url: URL): Promise<Page | null> {
  const piece = /^\/pieces\/([^/]+)\/credit$/.exec(url.pathname)?.[1];
  if (!piece) return null;
  if (!PIECE_NAME.test(piece) || !currentVersion(db, piece)) return { status: 404, body: page(site, person, NOT_FOUND.title, NOT_FOUND.body) };

  const answer = (status: number, above: Html | null = null): Page => {
    const v = currentVersion(db, piece)!;
    const body = html`${heading(piece, v, v.version, "credit")}
${above}
${editor(v, waitingCredits(db, piece).length > 0, piece)}`;
    return { status, body: page(site, person, titleOf(v.source) ?? piece, body, PROVENANCE_ELEMENT_PATH) };
  };
  const refused = (status: number, why: string) => answer(status, problem(`The credit isn't saved. ${why}`));
  if (req.method !== "POST") return answer(200);

  const sent = await readForm(req, MAX_FORM);
  const unchanged = () => answer(200, html`<p role="status">Nothing has changed, so there is no new version.</p>`);
  // The element sends nothing until something is changed in it.
  if (!sent.get("fields")) return unchanged();
  let fields: unknown;
  try {
    fields = JSON.parse(sent.get("fields")!);
  } catch {
    throw new BadRequest("The form can't be read.");
  }
  // The changes are to the credit that the person saw. A newer version may have another text, but not another credit.
  const seen = getVersion(db, piece, sent.get("base_version") ?? "")?.credit;
  const changedSince = () => JSON.stringify(seen) !== JSON.stringify(currentVersion(db, piece)!.credit);
  const changed = "Someone changed it after you opened this page. Make your changes to the one that is here now.";
  if (seen === undefined || changedSince()) return refused(409, changed);

  const got = await provenance?.edit(seen, fields, person);
  if (!got) return refused(502, UNAVAILABLE);
  const { error, changed: differs, provenance: credit } = got.body as { error?: { message?: unknown }; changed?: unknown; provenance?: Details["credit"] };
  if (got.status !== 200) return refused(422, typeof error?.message === "string" ? error.message : "provenance-mcp refused the change.");
  if (differs !== true) return unchanged();
  // Someone may have saved while provenance-mcp was asked.
  if (changedSince()) return refused(409, changed);
  try {
    const { result } = savePiece(db, piece, { base_version: currentVersion(db, piece)!.version, credit }, { name: person, kind: "person" });
    if (result === "stale") return refused(409, "Someone saved a newer version just now. Try again.");
    return result === "saved" ? { status: 303, body: "", location: address(piece) } : unchanged();
  } catch (error) {
    if (!(error instanceof SaveError)) throw error;
    return refused(400, error.message);
  }
}
