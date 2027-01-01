// @ts-check
/** On the page with a piece's finished text: makes of the preview what other editors can take, shows it, and copies it. */

/** Blocks that stand apart from the running text. Their look and most of their names are in the style sheet, which isn't copied. */
const BOXES = `${["note", "sidebar", "callout", "bridge", "epigraph"].map((d) => `:is(div, aside, section)[data-iasp-delivery=${d}]`).join()}, div[data-iasp-modifiers]:not([data-iasp-delivery]), div.pull-quote, div.sidenote`;
/** What an editor may make something of. Names and classes mean nothing outside the page they were made for. */
const KEPT = new Set(["href", "src", "alt", "title", "colspan", "rowspan", "start", "type", "lang", "dir", "width", "height"]);

/** @param {Element | null | undefined} element */
const textOf = (element) => (element?.textContent ?? "").replace(/\s+/g, " ").trim();

/** What a box is called, or null for a quotation, which needs no name. @param {Element} box */
function nameOf(box) {
  if (box.matches("[data-iasp-delivery=epigraph], .pull-quote, .sidenote")) return null;
  if (box.classList.contains("ai")) return "AI disclosure";
  const delivery = box.getAttribute("data-iasp-delivery") ?? "note";
  const name = (delivery === "note" && box.getAttribute("data-iasp-modifiers")?.split(/[\s-]/)[0]) || delivery;
  return name[0].toUpperCase() + name.slice(1);
}

/**
 * Changes the preview's document into the text to publish. It has to be a document of its own, which runs and loads nothing.
 * @param {Document} doc
 */
export function finish(doc) {
  const { body } = doc;
  for (const e of body.querySelectorAll("script, style, link, meta, template, .sidebar-badge-row, .sidebar-inline-glyph, .footnote-back, [role=doc-backlink]")) e.remove();
  const comments = doc.createTreeWalker(body, 128 /* comments */);
  const found = [];
  while (comments.nextNode()) found.push(comments.currentNode);
  for (const c of found) /** @type {Comment} */ (c).remove();

  const block = body.querySelector("#title-block-header");
  let title = textOf(block?.querySelector(".title"));
  const subtitle = textOf(block?.querySelector(".subtitle"));
  block?.remove();
  // The title again, when the text starts with it.
  const first = body.querySelector("h1");
  if (first) {
    const before = doc.createRange();
    before.setStart(body, 0);
    before.setEndBefore(first);
    const above = before.cloneContents();
    if (!above.textContent?.trim() && !above.querySelector("img, svg, hr, table")) {
      title ||= textOf(first);
      first.remove();
    }
  }

  for (const box of body.querySelectorAll(BOXES)) {
    const name = nameOf(box);
    if (name === null && box.querySelector("blockquote")) continue;
    const quotation = doc.createElement("blockquote");
    if (name !== null) quotation.append(Object.assign(doc.createElement("p"), { innerHTML: "<strong></strong>" }));
    quotation.querySelector("strong")?.append(name ?? "");
    quotation.append(...box.childNodes);
    box.replaceWith(quotation);
  }
  // Notes 1 and 2 side by side would read as note 12 without their links.
  const marks = [...body.querySelectorAll(".footnote-ref")];
  marks.forEach((mark, i) => {
    const block = "p, li, td, th, div, h1, h2, h3, h4, h5, h6";
    if (!i || marks[i - 1].closest(block) !== mark.closest(block)) return;
    const between = doc.createRange();
    between.setStartAfter(marks[i - 1]);
    between.setEndBefore(mark);
    if (!between.toString()) (mark.querySelector("sup") ?? mark).prepend(",");
  });
  for (const a of body.querySelectorAll('a[href^="#"]')) a.replaceWith(...a.childNodes);

  const images = body.querySelectorAll("img").length;
  const missing = body.querySelectorAll(".iasp-image-not-shown").length;
  for (const e of body.querySelectorAll("*")) {
    if (e.namespaceURI !== "http://www.w3.org/1999/xhtml") continue; // a formula or a drawing needs all it has
    for (const name of e.getAttributeNames()) if (!KEPT.has(name)) e.removeAttribute(name);
  }
  for (const e of [...body.querySelectorAll("span")]) if (!e.childNodes.length) e.remove();
  return { title, subtitle, html: body.innerHTML.trim(), text: body.textContent?.replace(/[ \t]*\n\s*\n\s*/g, "\n\n").trim() ?? "", images, missing };
}

function start() {
  const frame = /** @type {HTMLIFrameElement | null} */ (document.querySelector("iframe[srcdoc]"));
  const part = document.getElementById("copying");
  if (!frame || !part) return;
  const made = finish(new DOMParser().parseFromString(frame.srcdoc, "text/html"));
  frame.title = "The text that is copied";
  frame.srcdoc = `<!DOCTYPE html><meta charset="utf-8"><style>body { font: 1rem/1.6 Georgia, serif; max-width: 40rem; margin: 1rem auto; padding: 0 1rem; } img { max-width: 100%; } blockquote { border-left: 3px solid #999; margin-left: 0; padding-left: 1rem; }</style>${made.html}`;

  const fields = /** @type {HTMLElement} */ (document.getElementById("fields"));
  for (const [label, value] of [["Title", made.title], ["Subtitle", made.subtitle]]) {
    if (!value) continue;
    const row = fields.appendChild(document.createElement("tr"));
    row.appendChild(Object.assign(document.createElement("th"), { scope: "row", textContent: label }));
    row.appendChild(document.createElement("td")).textContent = value;
  }
  const notes = /** @type {HTMLElement} */ (document.getElementById("notes"));
  const note = (/** @type {string} */ text) => (notes.appendChild(document.createElement("li")).textContent = text);
  if (made.images) note(`Images in it: ${made.images}. Some places drop pasted images, so check that they arrived.`);
  if (made.missing) note(`Images that couldn't be fetched: ${made.missing}. Where they belong, the text says so. Put them in by hand.`);

  document.getElementById("copy")?.addEventListener("click", () => {
    const copied = /** @type {HTMLElement} */ (document.getElementById("copied"));
    // The newer clipboard interface isn't there over plain HTTP, which is how this site is reached.
    let done = false;
    const give = (/** @type {ClipboardEvent} */ event) => {
      event.clipboardData?.setData("text/html", made.html);
      event.clipboardData?.setData("text/plain", made.text);
      event.preventDefault();
      done = true;
    };
    document.addEventListener("copy", give);
    try {
      getSelection()?.selectAllChildren(copied); // some browsers copy only when something is selected
      document.execCommand("copy");
    } finally {
      document.removeEventListener("copy", give);
      getSelection()?.removeAllRanges();
    }
    copied.textContent = done ? "Copied. Paste it into the other place's editor." : "This browser didn't copy it. Click in the text below, select all of it and copy it.";
  });
  part.hidden = false;
}

if (typeof document !== "undefined") start();
