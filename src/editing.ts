import { readFileSync } from "node:fs";
import type http from "node:http";
import { readForm, readJsonForm } from "./body.js";
import type { DB } from "./db.js";
import { type Html, html } from "./html.js";
import { ELEMENT_PATH, type Iasp } from "./iasp.js";
import { address, detailChanges, NOT_FOUND, type Page, page, problem, sourceChanges, previewOf, textarea } from "./pages.js";
import { NO_DETAILS, currentVersion, type Details, type FullVersion, getVersion, nameProblem, PIECE_NAME, type SaveRequest, SaveError, savePiece, sourceProblem } from "./pieces.js";
import type { Settings } from "./settings.js";
import { titleOf } from "./title.js";
import { plain, savedFrom, startWorking, workingOn, type WorkingText } from "./working.js";

/**
 * The form in which a person starts or changes a piece. Whatever goes wrong with a save, the answer has the form again
 * with their text in it.
 *
 * With `assets/typora.js` the source can be written in an editor on the person's own computer instead: see `working.ts`.
 */

export const TYPORA_SCRIPT_PATH = "/scripts/typora.js";
export const typoraScript = () => readFileSync(new URL("../assets/typora.js", import.meta.url), "utf8");

/** A form sends every character as up to nine. This holds the longest source and BibTeX. */
const MAX_FORM = 8 * 1024 * 1024;

const FIELDS = ["name", "working", "base_version", "source", "for_kind", "for_id", "stage", "csl", "bibtex_content"] as const;
type Fields = Record<(typeof FIELDS)[number], string>;

const fieldsOf = (piece: string, v: FullVersion | null, working: WorkingText | null): Fields => ({
  name: piece,
  working: working?.id ?? "",
  base_version: v?.version ?? "",
  source: working?.source ?? v?.source ?? "",
  for_kind: v?.for?.kind ?? "",
  for_id: v?.for?.id ?? "",
  stage: v?.stage ?? "",
  csl: v?.csl ?? "",
  bibtex_content: v?.bibtex_content ?? "",
});

/**
 * A browser sends every line break as CR LF, whatever the text had. This puts back those of the text it started from,
 * or else every line would count as changed. Where they were mixed, an edited text gets the plain kind.
 */
export function withLineBreaksOf(before: string, sent: string): string {
  const text = plain(sent);
  if (text === plain(before)) return before;
  return /\r\n/.test(before) && !/\r(?!\n)|(?<!\r)\n/.test(before) ? text.replaceAll("\n", "\r\n") : text;
}

/** What the form asks to save, next to the version it started from. A detail that is as it was isn't sent. */
function requestOf(f: Fields, base: FullVersion | null): SaveRequest & { source: string } {
  const kind = f.for_kind.trim();
  const id = f.for_id.trim();
  if (!kind !== !id) throw new SaveError("Give both what kind of thing the piece is for and its id, or neither.");
  const asked: Omit<Details, "credit"> = {
    for: kind ? { kind, id } : null,
    stage: (f.stage || null) as Details["stage"],
    csl: f.csl.trim() || null,
    bibtex_content: f.bibtex_content.trim() ? withLineBreaksOf(base?.bibtex_content ?? "", f.bibtex_content) : null,
  };
  const was = (key: keyof typeof asked) => JSON.stringify(base?.[key] ?? null);
  const changed = Object.fromEntries(Object.entries(asked).filter(([key, value]) => JSON.stringify(value) !== was(key as keyof typeof asked)));
  return { base_version: base?.version ?? null, source: withLineBreaksOf(base?.source ?? "", f.source), ...changed };
}

interface FormOptions {
  /** Null for a new piece. */
  piece: string | null;
  targets: readonly string[];
  save?: string;
}

const choice = (name: string, label: string, value: string, options: [string, string][]) =>
  html`<label>${label} <select name="${name}">${options.map(([v, text]) => (v === value ? html`<option value="${v}" selected>${text}</option>` : html`<option value="${v}">${text}</option>`))}</select></label>`;

function form(f: Fields, { piece, targets, save = "Save version" }: FormOptions): Html {
  const kinds = [...new Set([...targets, f.for_kind])].filter(Boolean);
  return html`<form method="post" class="edit">
<input type="hidden" name="base_version" value="${f.base_version}">
<input type="hidden" name="working" value="${f.working}">
${!piece && html`<p><label>Name, as in a web address: <input name="name" value="${f.name}" required maxlength="100" pattern="[a-z0-9]+(-[a-z0-9]+)*" placeholder="why-tides-turn"></label> <span class="quiet">It can't be changed later.</span></p>`}
<div id="typora" hidden>
<p role="status"></p>
<p><button type="button" id="open">Edit in Typora</button> <button type="button" id="here" hidden>Edit here instead</button></p>
</div>
${textarea('name="source" class="long" spellcheck="true"', "Source, in IASP Markdown", f.source)}
<details${(f.for_kind || f.stage || f.csl || f.bibtex_content || (!piece && kinds.length)) && html` open`}><summary>${kinds.length > 0 && "What it is for, and "}citation settings</summary>
${kinds.length > 0 && html`<p>${choice("for_kind", "For", f.for_kind, [["", "nothing"], ...kinds.map((k): [string, string] => [k, k])])} <label>with the id <input name="for_id" value="${f.for_id}" maxlength="200"></label></p>`}
<p><label>Citation style <input name="csl" value="${f.csl}" maxlength="100" placeholder="the site's own"></label> ${choice("stage", "Passages shown", f.stage, [["", "as usual"], ["final", "those of the final text"], ["draft", "those of a draft"]])}</p>
<p>BibTeX for works the library doesn't hold:</p>
${textarea('name="bibtex_content" class="short"', "BibTeX for works the library doesn't hold", f.bibtex_content)}
</details>
<p><button name="do" value="save">${save}</button> <button name="do" value="preview">Check and preview, without saving</button>${piece && html` <a href="${address(piece)}">Leave without saving</a>`}</p>
</form>`;
}

/** `/new` and `/pieces/<name>/edit`; null for any other address. */
export async function editingPage(db: DB, { site, targets }: Pick<Settings, "site" | "targets">, person: string, iasp: Iasp, req: http.IncomingMessage, url: URL): Promise<Page | null> {
  const piece = /^\/pieces\/([^/]+)\/edit$/.exec(url.pathname)?.[1] ?? null;
  if (!piece && url.pathname !== "/new") return null;
  const current = piece && PIECE_NAME.test(piece) ? currentVersion(db, piece) : null;
  if (piece && !current) return { status: 404, body: page(site, person, NOT_FOUND.title, NOT_FOUND.body) };
  const started = piece ?? url.searchParams.get("name") ?? "";
  // Someone saved it as a piece since.
  if (!piece && req.method !== "POST" && PIECE_NAME.test(started) && currentVersion(db, started)) return { status: 303, body: "", location: address(started, "edit") };

  const answer = (status: number, f: Fields, more: { above?: Html; below?: Html; preview?: Html; save?: string } = {}): Page => {
    const title = piece ? `Edit ${titleOf(f.source) ?? piece}` : "New piece";
    const body = html`<h1>${title}</h1>
${current && html`<p class="quiet">${piece} · from version ${getVersion(db, piece!, f.base_version)?.number ?? "?"}</p>`}
${more.above}
${form(f, { piece, targets, save: more.save })}
${more.below}
<div id="preview">${more.preview}</div>`;
    // Kept by the browser, so that going back to the form after a failed save brings the person's text back.
    return { status, body: page(site, person, title, body, [ELEMENT_PATH, TYPORA_SCRIPT_PATH]), cache: "private, no-cache" };
  };
  if (req.method !== "POST") {
    const working = workingOn(db, started);
    return answer(200, fieldsOf(started, working ? working.base_version === null ? null : getVersion(db, started, working.base_version) : current, working));
  }

  const sent = await readForm(req, MAX_FORM);
  const f = Object.fromEntries(FIELDS.map((k) => [k, plain(sent.get(k) ?? "")])) as Fields;
  const name = piece ?? f.name.trim();
  const base = piece ? getVersion(db, piece, f.base_version) : null;
  try {
    const request = requestOf(f, base);
    if (sent.get("do") === "preview") return answer(200, f, { preview: await previewOf(iasp, request.source, { ...NO_DETAILS, ...base, ...request }) });
    if (!request.source.trim()) throw new SaveError("There is no text to save.");
    // A version that isn't there is passed on as it is, to be refused.
    const result = savePiece(db, name, { ...request, base_version: piece ? f.base_version : null }, { name: person, kind: "person" }, targets);
    if (result.result === "saved") {
      if (f.working) savedFrom(db, f.working, name, result.version);
      // Back to the form while the text is open in an editor, to go on writing.
      return { status: 303, body: "", location: address(name, f.working && "edit") };
    }
    if (result.result === "unchanged") return answer(200, f, { above: html`<p role="status">Nothing has changed, so there is no new version.</p>` });
    if (result.result === "bad-changes") throw new Error("A form sends no list of changes.");
    if (!piece) return answer(409, f, { above: problem(`There is a piece named '${name}' already. Nothing was saved. Give this one another name.`) });
    // Someone saved since. What they did shows as undone here, for the person to work back in.
    const now = currentVersion(db, piece)!;
    const mine = requestOf(f, now);
    return answer(409, { ...f, base_version: now.version }, {
      above: html`${problem(`Your text isn't saved: ${now.saved_by} saved version ${now.number} after you started. Your text is still in the form.`)}
<p>Below the form is what saving yours would change in version ${now.number}. Put back into your text and settings what should stay from theirs, then save.</p>`,
      save: `Save mine after version ${now.number}`,
      below: html`<h2>From version ${now.number} to your text</h2>
${detailChanges(now, { ...now, ...mine })}
${await sourceChanges(iasp, { label: `Version ${now.number}`, source: now.source }, { label: "Your text", source: mine.source }, f.stage || null)}`,
    });
  } catch (error) {
    if (!(error instanceof SaveError)) throw error;
    return answer(400, f, { above: problem(`Nothing was saved. ${error.message}`) });
  }
}

export const START_PATH = "/working";

/** The form's script asks for an address at which an editor on the person's computer can read the text and send it back. */
export async function startEditor(db: DB, req: http.IncomingMessage): Promise<{ status: number; body: object }> {
  const sent = (await readJsonForm(req, MAX_FORM)) as Partial<Record<string, unknown>> | null;
  const { piece, base_version, source } = sent ?? {};
  const refused = (status: number, error: string) => ({ status, body: { error } });
  if (typeof piece !== "string" || typeof base_version !== "string" || typeof source !== "string") return refused(400, "Send the piece's name, the version and the source.");
  const misnamed = nameProblem(piece);
  if (misnamed) return refused(400, misnamed);
  const base = base_version ? getVersion(db, piece, base_version) : null;
  if (base_version && !base) return refused(400, "There is no such version.");
  if (!base && currentVersion(db, piece)) return refused(409, `There is a piece named '${piece}' already. Give this one another name.`);
  const text = withLineBreaksOf(base?.source ?? "", source);
  const unfit = sourceProblem(text); // with its own line breaks, which can make it longer
  if (unfit) return refused(400, unfit);
  const id = startWorking(db, piece, base?.version ?? null, text);
  return id ? { status: 201, body: { id } } : refused(409, "There is text from Typora for this piece that isn't saved as a version. It is in the list on the first page.");
}
