import { JSDOM } from "jsdom";
import { describe, expect, it } from "vitest";
import { finish } from "../assets/finished.js";

const made = (body: string) => finish(new JSDOM(`<!DOCTYPE html><title>x</title><style>p { color: red }</style><body>${body}</body>`).window.document);

describe("the finished text", () => {
  it("leaves out the title, where the places have fields for it", () => {
    const header = '<header id="title-block-header"><h1 class="title">Why <em>Tides</em>\nTurn</h1><p class="subtitle">And when</p><p class="author">Ana</p></header>';
    expect(made(`<div>${header}<section><h1>Why Tides Turn</h1><p>Text.</p></section></div>`)).toMatchObject({ title: "Why Tides Turn", subtitle: "And when", html: "<div><section><p>Text.</p></section></div>", text: "Text." });
    expect(made("<!-- x --><h1>Tides</h1><p>Text.</p>")).toMatchObject({ title: "Tides", subtitle: "", html: "<p>Text.</p>" });
    // A heading that something comes before is part of the text.
    for (const before of ["<p>First.</p>", '<img src="data:image/png;base64,AA==">']) expect(made(`${before}<h1>Part</h1>`)).toMatchObject({ title: "", html: expect.stringContaining("<h1>Part</h1>") });
  });

  it("sets boxes apart, and names them", () => {
    const box = (attributes: string, inner = "<p>In it.</p>") => made(`<div ${attributes}>${inner}</div>`).html;
    const named = (name: string) => `<blockquote><p><strong>${name}</strong></p><p>In it.</p></blockquote>`;
    expect(box('class="note warning" data-iasp-delivery="note" data-iasp-modifiers="warning"')).toBe(named("Warning"));
    expect(box('class="note insight major" data-iasp-delivery="note" data-iasp-modifiers="insight-major"')).toBe(named("Insight"));
    expect(box('class="note ai" data-iasp-delivery="note" data-iasp-modifiers="disclosure"')).toBe(named("AI disclosure"));
    expect(box('class="note" data-iasp-delivery="note"')).toBe(named("Note"));
    expect(box('class="example" data-iasp-modifiers="example"')).toBe(named("Example"));
    expect(box('data-iasp-delivery="sidebar" data-iasp-modifiers="methodology"', '<div class="sidebar-badge-row">🗒 SIDEBAR</div><p>In it.</p>')).toBe(named("Sidebar"));
    expect(box('data-iasp-delivery="sidebar"', '<p><span class="sidebar-inline-glyph">🗒</span>In it.</p>')).toBe(named("Sidebar"));
    expect(box('data-iasp-delivery="epigraph"')).toBe("<blockquote><p>In it.</p></blockquote>");
    expect(box('data-iasp-delivery="epigraph"', "<blockquote><p>In it.</p></blockquote>")).toBe("<div><blockquote><p>In it.</p></blockquote></div>");
    // One in another, and a word that is marked within a sentence.
    expect(box('data-iasp-delivery="sidebar"', '<div data-iasp-delivery="note"><p>In it.</p></div>')).toBe(`<blockquote><p><strong>Sidebar</strong></p>${named("Note")}</blockquote>`);
    expect(made('<p>A <span data-iasp-modifiers="definition">word</span>.</p>').html).toBe("<p>A <span>word</span>.</p>");
  });

  it("keeps links to elsewhere, and makes text of those within it", () => {
    expect(made('<p>So<a href="#fn1" class="footnote-ref"><sup>1</sup></a>, <a href="https://a.example/#b" class="x">there</a>.</p><ol><li id="fn1">Note.<a href="#fnref1" class="footnote-back">↩︎</a></li></ol>').html).toBe(
      '<p>So<sup>1</sup>, <a href="https://a.example/#b">there</a>.</p><ol><li>Note.</li></ol>',
    );
  });

  it("keeps the numbers of notes apart", () => {
    const mark = (n: number) => `<a href="#fn${n}" class="footnote-ref"><sup>${n}</sup></a>`;
    expect(made(`<p>So<span class="citation">${mark(1)}</span>${mark(2)}. And${mark(3)}</p><p>${mark(4)}</p>`).html).toBe("<p>So<span><sup>1</sup></span><sup>,2</sup>. And<sup>3</sup></p><p><sup>4</sup></p>");
  });

  it("drops what means nothing elsewhere, but not from a formula", () => {
    expect(made('<p id="a" class="b" style="c" data-d="e" onclick="f()">Text.<span property="dct:type"></span><script>x()</script></p>').html).toBe("<p>Text.</p>");
    expect(made('<table><tr><td colspan="2" class="x">1</td></tr></table>').html).toContain('<td colspan="2">');
    expect(made('<p><math display="block"><mi mathvariant="bold">x</mi></math></p>').html).toContain('<math display="block"><mi mathvariant="bold">');
  });

  it("counts the images, and those that are missing", () => {
    expect(made('<img src="data:image/png;base64,AA==" alt="Logo" class="x"><span class="iasp-image-not-shown">Image not shown: Sea</span>')).toMatchObject({ images: 1, missing: 1, html: expect.stringContaining('<img src="data:image/png;base64,AA==" alt="Logo">') });
  });
});
