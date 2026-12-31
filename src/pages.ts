import type { DB } from "./db.js";
import { Html, html } from "./html.js";
import { ELEMENT_PATH, type Iasp, type Issue } from "./iasp.js";
import { currentVersion, type Details, type FullVersion, getVersion, listPieces, listVersions, PIECE_NAME, type Target, type Version } from "./pieces.js";
import { titleOf } from "./title.js";

/** The pages for reading pieces. Only a signed-in person gets here; nothing in them changes anything. */

export interface Page {
  status: number;
  body: string;
}

const PER_PAGE = 50;

const STYLE = new Html(`
  :root { color-scheme: light dark; }
  body { font: 1rem/1.5 system-ui, sans-serif; max-width: 56rem; margin: 0 auto; padding: 1rem 1rem 4rem; }
  header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 0 1rem; font-size: .9em; }
  h1 { line-height: 1.2; margin-bottom: .25rem; }
  nav a { margin-right: 1rem; }
  nav a[aria-current] { font-weight: 600; color: inherit; text-decoration: none; }
  table { border-collapse: collapse; width: 100%; margin: 1rem 0; }
  th, td { text-align: left; vertical-align: top; padding: .35rem .75rem .35rem 0; border-bottom: 1px solid #8884; overflow-wrap: anywhere; }
  .quiet { opacity: .75; font-size: .9em; }
  .problem { border-left: 4px solid #d97706; padding-left: .75rem; }
  .error { font-weight: 600; }
  .source, textarea, td pre { font: .875rem/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
  td pre { margin: 0; }
  .source { counter-reset: line; border: 1px solid #8886; padding: .5rem; }
  .source span { display: block; padding-left: 3.5rem; min-height: 1.5em; counter-increment: line; }
  .source span::before { content: counter(line); float: left; margin-left: -3.5rem; width: 2.75rem; text-align: right; opacity: .55; }
  .source span:target { background: #f59e0b40; }
  textarea { box-sizing: border-box; width: 100%; height: 20rem; }
  iframe { width: 100%; height: 80vh; border: 1px solid #8886; background: #fff; }
`);

export function page(site: string, person: string, title: string, body: Html, script = false): string {
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title === site ? site : `${title} · ${site}`}</title>
<style>${STYLE}</style>
${script && html`<script type="module" src="${ELEMENT_PATH}"></script>`}
</head>
<body>
<header><a href="/">${site}</a><span>Signed in as ${person}.</span></header>
<main>
${body}
</main>
</body>
</html>
`.text;
}

const address = (name: string, view = "", query: Record<string, string> = {}) => {
  const search = new URLSearchParams(query).toString();
  return `/pieces/${name}${view && `/${view}`}${search && `?${search}`}`;
};
const when = (iso: string) => html`<time datetime="${iso}">${iso.slice(0, 16).replace("T", " ")} UTC</time>`;
const by = ({ saved_by, saver_kind }: Pick<Version, "saved_by" | "saver_kind">) => html`${saved_by}${saver_kind === "agent" && !saved_by.startsWith("agent ") && " (agent)"}`;
const target = (t: Target | null) => t && `${t.kind} ${t.id}`;
const problem = (text: string) => html`<p class="problem">${text}</p>`;

function listPage(db: DB, site: string, search: URLSearchParams): { title: string; body: Html } {
  const query = (search.get("query") ?? "").trim().slice(0, 200);
  const asked = Number(search.get("offset"));
  const offset = Number.isSafeInteger(asked) && asked > 0 ? asked : 0;
  const { total, pieces } = listPieces(db, { query, limit: PER_PAGE, offset });
  const part = (from: number) => `/?${new URLSearchParams({ ...(query && { query }), offset: String(from) })}`;
  return {
    title: site,
    body: html`<h1>${site}</h1>
<form><label>Find in names and text: <input type="search" name="query" value="${query}" maxlength="200"></label> <button>Find</button></form>
${
  pieces.length
    ? html`<table>
<thead><tr><th>Piece</th><th>For</th><th>Versions</th><th>Last saved</th></tr></thead>
<tbody>${pieces.map((p) => html`<tr><td><a href="${address(p.name)}">${p.title ?? p.name}</a><br><span class="quiet">${p.name}</span></td><td>${target(p.for)}</td><td>${p.versions}</td><td>${when(p.saved_at)}<br><span class="quiet">${by(p)}</span></td></tr>`)}</tbody>
</table>`
    : html`<p>${total ? "There are no more pieces." : query ? `Nothing has “${query}” in it.` : "There are no pieces yet."}</p>`
}
<nav>${offset > 0 && html`<a href="${part(Math.max(0, offset - PER_PAGE))}">Later saved</a>`}${offset + pieces.length < total && html`<a href="${part(offset + PER_PAGE)}">Earlier saved</a>`}</nav>`,
  };
}

/** The credit as stored: names, with whatever else is kept about each. */
function creditText(credit: Details["credit"]): string | null {
  if (!credit) return null;
  const { contributors, collaboration, reviewedBy } = credit as { contributors: (string | { name: string; model?: unknown; kind?: unknown })[]; collaboration?: unknown; reviewedBy?: unknown };
  const names = contributors.map((c) => {
    if (typeof c === "string") return c;
    const more = [c.kind, c.model].filter((v) => typeof v === "string");
    return more.length ? `${c.name} (${more.join(", ")})` : c.name;
  });
  return [names.join("; "), typeof collaboration === "string" && `Collaboration: ${collaboration}`, typeof reviewedBy === "string" && `Reviewed by ${reviewedBy}`].filter(Boolean).join("\n");
}

/** What a version has besides its source, for people to read. Null where it has none. */
const detailRows = (v: Details): [label: string, value: string | null][] => [
  ["For", target(v.for)],
  ["Credit", creditText(v.credit)],
  ["Stage", v.stage],
  ["Citation style", v.csl],
  ["BibTeX", v.bibtex_content],
];

function heading(piece: string, v: FullVersion, current: string, view: string): Html {
  const query: Record<string, string> = v.version === current ? {} : { version: v.version };
  const links: [string, string, string][] = [
    ["", "Source", address(piece, "", query)],
    ["preview", "Preview and checks", address(piece, "preview", query)],
    ["changes", "Changes", address(piece, "changes", query)],
  ];
  return html`<h1>${titleOf(v.source) ?? piece}</h1>
<p class="quiet">${piece} · version ${v.number}${v.version === current ? " (current)" : html`, an earlier one (<a href="${address(piece)}">see the current one</a>)`} · saved ${when(v.saved_at)} by ${by(v)}</p>
<nav>${links.map(([id, label, href]) => (id === view ? html`<a href="${href}" aria-current="page">${label}</a>` : html`<a href="${href}">${label}</a>`))}</nav>`;
}

const numbered = (source: string) => html`<h2>Source</h2>
<div class="source">${source.split(/\r\n|\r|\n/).map((line, i) => html`<span id="L${i + 1}">${line}</span>`)}</div>`;

function sourceView(db: DB, piece: string, v: FullVersion): Html {
  const details = detailRows(v).filter(([, value]) => value !== null);
  return html`${details.length > 0 && html`<table><tbody>${details.map(([label, value]) => html`<tr><th scope="row">${label}</th><td><pre>${value}</pre></td></tr>`)}</tbody></table>`}
${numbered(v.source)}
<h2>Versions</h2>
<table>
<thead><tr><th>Version</th><th>Saved</th><th>By</th><th></th></tr></thead>
<tbody>${listVersions(db, piece)
    .reverse()
    .map((o) => html`<tr><td><a href="${address(piece, "", { version: o.version })}">${o.number}</a>${o.version === v.version && " (shown)"}</td><td>${when(o.saved_at)}</td><td>${by(o)}</td><td>${o.base && html`<a href="${address(piece, "changes", { version: o.version })}">What changed</a>`}</td></tr>`)}</tbody>
</table>`;
}

const issueRow = (piece: string, version: string, i: Issue) =>
  html`<tr><td>${typeof i.line === "number" && html`<a href="${address(piece, "", { version })}#L${i.line}">line ${i.line}</a>`}</td><td><span class="${i.severity === "error" && "error"}">${i.severity}</span></td><td>${i.message}${i.suggestion && html`<br><span class="quiet">${i.suggestion}</span>`}</td></tr>`;

async function previewView(iasp: Iasp, piece: string, v: FullVersion): Promise<Html> {
  const got = await iasp.preview(v.source, v.stage);
  if ("problem" in got) return html`${problem(`There is no preview: ${got.problem}`)}
${numbered(v.source)}`;
  const { html: document, issues, warnings } = got.answer;
  return html`<h2>Checks</h2>
${issues.length || warnings.length ? html`<table><tbody>${issues.map((i) => issueRow(piece, v.version, i))}${warnings.map((w) => html`<tr><td></td><td>renderer</td><td>${String(w)}</td></tr>`)}</tbody></table>` : html`<p>Nothing to report.</p>`}
<h2>Preview</h2>
<p class="quiet">This isn't how it will look on the site. Saved quotes, library records, images and the credit line aren't fetched for it yet, so quotes show as unchecked and citations as unresolved.</p>
<iframe sandbox="" title="Preview" srcdoc="${document}"></iframe>`;
}

/** A line break first in a textarea is dropped by the browser, so one is put there for it. */
const textarea = (mark: string, label: string, text: string) => html`<textarea ${new Html(mark)} readonly aria-label="${label}">
${text}</textarea>`;

async function changesView(iasp: Iasp, piece: string, before: FullVersion | null, v: FullVersion, versions: Version[]): Promise<Html> {
  const earlier = versions.filter((o) => o.number < v.number).reverse();
  if (!before) return html`<p>This is the first version, so there is nothing to compare it with.</p>`;
  const was = detailRows(before);
  const details = detailRows(v).flatMap(([label, value], i) => (value === was[i][1] ? [] : [{ label, value, old: was[i][1] }]));
  // Two credits can differ in something that isn't shown above.
  if (!details.some((d) => d.label === "Credit") && JSON.stringify(before.credit) !== JSON.stringify(v.credit)) {
    details.push({ label: "Credit (as stored)", old: before.credit && JSON.stringify(before.credit, null, 1), value: v.credit && JSON.stringify(v.credit, null, 1) });
  }
  const got = before.source === v.source ? null : await iasp.compare(before.source, v.source, v.stage);
  const none = html`<span class="quiet">none</span>`;
  return html`<p>From version <a href="${address(piece, "", { version: before.version })}">${before.number}</a> to version ${v.number}.</p>
${
  earlier.length > 1 &&
  html`<form><input type="hidden" name="version" value="${v.version}"><label>Compare with version <select name="from">${earlier.map((o) => html`<option value="${o.version}"${o.version === before.version && new Html(" selected")}>${o.number}, ${o.saved_at.slice(0, 10)}, ${o.saved_by}</option>`)}</select></label> <button>Compare</button></form>`
}
${details.length > 0 && html`<h2>Details</h2>
<table><thead><tr><th></th><th>Before</th><th>After</th></tr></thead>
<tbody>${details.map((d) => html`<tr><th scope="row">${d.label}</th><td>${d.old === null ? none : html`<pre>${d.old}</pre>`}</td><td>${d.value === null ? none : html`<pre>${d.value}</pre>`}</td></tr>`)}</tbody></table>`}
<h2>Source</h2>
${
  got
    ? html`${"problem" in got && problem(got.problem)}
<iasp-changes${"answer" in got && html` comparison="${JSON.stringify(got.answer)}"`}>
${textarea("data-before", `Version ${before.number}`, before.source)}
${textarea("data-after", `Version ${v.number}`, v.source)}
</iasp-changes>`
    : html`<p>The source is the same.</p>`
}`;
}

const NOT_FOUND = { status: 404, title: "Not found", body: html`<h1>Not found</h1><p>There is no such piece, version or page.</p>` };

/** The page at an address. One that needs iasp-mcp is still answered without it. */
export async function readingPage(db: DB, site: string, person: string, iasp: Iasp, url: URL): Promise<Page> {
  const answer = ({ status = 200, title, body, script }: { status?: number; title: string; body: Html; script?: boolean }): Page => ({ status, body: page(site, person, title, body, script) });
  if (url.pathname === "/") return answer(listPage(db, site, url.searchParams));

  const [, piece, view = ""] = /^\/pieces\/([^/]+)(?:\/(preview|changes))?$/.exec(url.pathname) ?? [];
  const current = piece && PIECE_NAME.test(piece) ? currentVersion(db, piece) : null;
  const wanted = url.searchParams.get("version");
  const v = current && (wanted === null || wanted === current.version ? current : getVersion(db, piece, wanted));
  if (!current || !v) return answer(NOT_FOUND);

  let body: Html;
  if (view === "preview") body = await previewView(iasp, piece, v);
  else if (view === "changes") {
    const from = url.searchParams.get("from") ?? v.base;
    const before = from === null ? null : getVersion(db, piece, from);
    if (from !== null && !(before && before.number < v.number)) return answer(NOT_FOUND);
    body = await changesView(iasp, piece, before, v, listVersions(db, piece));
  } else body = sourceView(db, piece, v);
  return answer({ title: titleOf(v.source) ?? piece, body: html`${heading(piece, v, current.version, view)}
${body}`, script: view === "changes" });
}
