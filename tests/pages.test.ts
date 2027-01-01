import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { type Iasp, iaspAt } from "../src/iasp.js";
import { type SaveRequest, savePiece } from "../src/pieces.js";
import { createServer } from "../src/server.js";
import { signedInAs } from "./signed-in.js";

const ana = { name: "Ana", kind: "person" } as const;
const agent = { name: "agent through claude.ai", kind: "agent" } as const;
const NASTY = `</textarea></script><script>alert("x")</script> & 'q' $& $1`;

const servers: http.Server[] = [];
const listen = async (server: http.Server) => {
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
afterAll(() => servers.forEach((s) => s.close()));
afterEach(() => vi.restoreAllMocks());

let db: DB;
let base: string;
let person: string | null;
const iasp = {
  preview: vi.fn<Iasp["preview"]>(),
  compare: vi.fn<Iasp["compare"]>(),
  element: vi.fn<Iasp["element"]>(),
  saveDraft: vi.fn<Iasp["saveDraft"]>(),
  post: vi.fn<Iasp["post"]>(),
};
const save = (piece: string, request: SaveRequest, saver: typeof ana | typeof agent = ana) => {
  const result = savePiece(db, piece, request, saver, ["catalogue"]);
  if (result.result !== "saved") throw new Error(result.result);
  return result.version;
};
const get = async (path: string, init?: RequestInit) => {
  const res = await fetch(base + path, init);
  return { status: res.status, type: res.headers.get("content-type"), csp: res.headers.get("content-security-policy"), text: await res.text() };
};
/** What a browser makes of the text in an attribute or between tags. */
const read = (text: string) => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));

beforeEach(async () => {
  db = openDb(":memory:");
  person = "Ana";
  for (const f of Object.values(iasp)) f.mockReset().mockResolvedValue({ problem: "iasp-mcp can't be reached right now." });
  base = await listen(createServer(db, { site: "essay", agentKey: null, appKeys: [], targets: ["catalogue"], iaspMcp: null, provenanceMcp: null, ghostDrafts: false, byHand: [], ghostPublishKey: null }, signedInAs(() => person), iasp));
});

describe("the list", () => {
  it("shows the pieces, and finds them by their text", async () => {
    expect((await get("/")).text).toContain("There are no pieces yet.");
    save("tides", { base_version: null, source: "# Why <Tides> Turn\n", for: { kind: "catalogue", id: "sea" } });
    save("winds", { base_version: null, source: "No title." }, agent);
    const { text } = await get("/");
    expect(text).toContain(`<a href="/pieces/tides">Why &#60;Tides&#62; Turn</a>`);
    expect(text).toContain("catalogue sea");
    expect(text).toContain(`<a href="/pieces/winds">winds</a>`);
    const found = (await get("/?query=turn")).text;
    expect([found.includes("/pieces/tides"), found.includes("/pieces/winds")]).toEqual([true, false]);
    expect((await get(`/?query=${encodeURIComponent('"><b>')}`)).text).toContain(`value="&#34;&#62;&#60;b&#62;"`);
  });

  it("is in parts when it is long", async () => {
    for (let i = 0; i < 51; i++) save(`piece-${i}`, { base_version: null, source: "x" });
    const count = (text: string) => text.match(/href="\/pieces\//g)?.length;
    const first = (await get("/")).text;
    expect([count(first), first.includes('href="/?offset=50"')]).toEqual([50, true]);
    const second = (await get("/?offset=50")).text;
    expect([count(second), second.includes('href="/?offset=0"')]).toEqual([1, true]);
    for (const odd of ["-5", "x", "1e99"]) expect(count((await get(`/?offset=${odd}`)).text), odd).toBe(50);
  });
});

describe("a piece", () => {
  it("shows its source as text, its details and its versions", async () => {
    const first = save("tides", { base_version: null, source: `# Tides\r\n${NASTY}\n`, for: { kind: "catalogue", id: "sea" }, credit: { contributors: ["Ana <a>", { name: "Claude", kind: "generative" }], reviewedBy: "Ben" } });
    save("tides", { base_version: first, source: "# Tides\nNew.\n", csl: "apa" }, agent);
    const now = (await get("/pieces/tides")).text;
    expect(now).toContain('<span id="L2">New.</span>');
    expect(now).toContain("version 2 (current)");
    expect(now).toContain("apa");
    expect(now).toContain("by agent through claude.ai</p>");
    expect(now).toContain(`href="/pieces/tides?version=${first}"`);

    const then = (await get(`/pieces/tides?version=${first}`)).text;
    expect(then).toContain("see the current one");
    expect(then).not.toContain("<script>alert");
    expect(read(/<span id="L2">(.*?)<\/span>/.exec(then)![1])).toBe(NASTY);
    expect(read(then)).toContain("Ana <a>; Claude (generative)\nReviewed by Ben");
  });

  it("isn't found when there is no such piece, version or page", async () => {
    save("tides", { base_version: null, source: "x" });
    for (const path of ["/pieces/none", "/pieces/tides?version=9-x", "/pieces/tides/changes?from=9-x", "/pieces/none/edit", "/pieces/tides/approve", "/pieces/", "/pieces/Tides"]) {
      const { status, type } = await get(path);
      expect([status, type], path).toEqual([404, "text/html; charset=utf-8"]);
    }
  });

  it("is shown to people only, and changed by none of these pages", async () => {
    save("tides", { base_version: null, source: "x" });
    for (const path of ["/pieces/tides", "/pieces/tides/preview", "/elements/iasp-editor.js"]) expect((await get(path, { method: "POST" })).status, path).toBe(405);
    person = null;
    for (const path of ["/", "/pieces/tides", "/pieces/none", "/elements/iasp-editor.js"]) expect((await get(path)).status, path).toBe(401);
    expect(iasp.element).not.toHaveBeenCalled();
  });
});

describe("the preview", () => {
  it("is in a frame that can run nothing, with what the checks found", async () => {
    const details = { stage: "draft", csl: "chicago-author-date", bibtex_content: "@book{a}", credit: { contributors: ["Ana"] } } satisfies Partial<SaveRequest>;
    const version = save("tides", { base_version: null, source: "One.\n", ...details });
    const issue = { severity: "error", code: "x", line: 1, message: "Bad <i>", suggestion: "Do & this" };
    iasp.preview.mockResolvedValue({ answer: { html: `<p title="a">${NASTY}</p>`, issues: [issue], warnings: ["Said <b>"] } });
    const { text, csp } = await get("/pieces/tides/preview");
    expect(iasp.preview).toHaveBeenCalledWith("One.\n", expect.objectContaining(details));
    expect(read(/<iframe sandbox="" title="Preview" srcdoc="([^"]*)"><\/iframe>/.exec(text)![1])).toBe(`<p title="a">${NASTY}</p>`);
    expect(text).toContain(`<a href="/pieces/tides?version=${version}#L1">line 1</a>`);
    expect(text).toContain("Bad &#60;i&#62;");
    expect(text).toContain("Said &#60;b&#62;");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self';");
  });

  it("says so when there is none, and shows the source", async () => {
    save("tides", { base_version: null, source: "One.\n" });
    const { status, text } = await get("/pieces/tides/preview");
    expect(status).toBe(200);
    expect(read(text)).toContain("There is no preview: iasp-mcp can't be reached right now.");
    expect(text).toContain('<span id="L1">One.</span>');
  });
});

describe("the changes", () => {
  it("are from the version before, or an earlier one that is asked for", async () => {
    const one = save("tides", { base_version: null, source: "\nOne.\n" });
    const two = save("tides", { base_version: one, source: NASTY, csl: "apa" });
    const three = save("tides", { base_version: two, source: "Three.\n" });
    const comparison = { identical: false, changes: [{ kind: "changed", old_text: NASTY }] };
    iasp.compare.mockResolvedValue({ answer: comparison });

    const { text } = await get("/pieces/tides/changes");
    expect(iasp.compare).toHaveBeenLastCalledWith(NASTY, "Three.\n", null);
    expect(JSON.parse(read(/<iasp-changes comparison="([^"]*)">/.exec(text)![1]))).toEqual(comparison);
    expect(text).toContain('<script type="module" src="/elements/iasp-editor.js"></script>');
    expect(text.match(/<\/textarea>/g)).toHaveLength(2);
    expect(text).not.toContain("<h2>Details</h2>");

    const wider = (await get(`/pieces/tides/changes?version=${three}&from=${one}`)).text;
    expect(iasp.compare).toHaveBeenLastCalledWith("\nOne.\n", "Three.\n", null);
    expect(wider).toContain("apa");
    // The first line break in a textarea is dropped by a browser, so the source's own comes after another.
    expect(wider).toMatch(/<textarea data-before [^>]*>\n\nOne\.\n<\/textarea>/);
  });

  it("show both texts when nothing can compare them", async () => {
    const one = save("tides", { base_version: null, source: "One.\n" });
    save("tides", { base_version: one, source: "Two.\n" });
    const { status, text } = await get("/pieces/tides/changes");
    expect(status).toBe(200);
    expect(text).toContain("<iasp-changes>");
    for (const shown of ["One.\n</textarea>", "Two.\n</textarea>"]) expect(text).toContain(shown);
  });

  it("show a change in the details alone, even one of the credit that isn't summed up", async () => {
    const one = save("tides", { base_version: null, source: "One.\n", credit: { contributors: ["Ana"] } });
    const two = save("tides", { base_version: one, credit: { contributors: ["Ana"], note: "hidden change" } });
    const { text } = await get("/pieces/tides/changes");
    expect(text).toContain("The source is the same.");
    expect(text).toContain("hidden change");
    expect(iasp.compare).not.toHaveBeenCalled();
    expect((await get(`/pieces/tides/changes?version=${one}`)).text).toContain("nothing to compare");
    // Only from an earlier version: not backwards, and not from itself.
    for (const [version, from] of [[one, two], [two, two]]) expect((await get(`/pieces/tides/changes?version=${version}&from=${from}`)).status).toBe(404);
  });
});

describe("iasp-mcp", () => {
  it("is asked with the source, and its script passed on", async () => {
    const asked: [string | undefined, unknown][] = [];
    const address = await listen(
      http.createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        asked.push([req.url, body && JSON.parse(body)]);
        res.end(req.method === "GET" ? "script" : JSON.stringify({ html: "<p>", issues: [], warnings: [], changes: [] }));
      }),
    );
    const real = iaspAt(address);
    expect(await real.preview("a", { stage: "draft", csl: "x", bibtex_content: "@b{c}", credit: { contributors: ["Ana"] } })).toMatchObject({ answer: { html: "<p>" } });
    expect(await real.compare("a", "b", null)).toMatchObject({ answer: { changes: [] } });
    expect(asked).toEqual([["/api/editor/preview", { source: "a", look_up: true, stage: "draft", csl: "x", bibtex_content: "@b{c}", credit: { provenance: { contributors: ["Ana"] }, placement: "titlepage" } }], ["/api/editor/compare", { before: "a", after: "b" }]]);

    iasp.element.mockImplementation(real.element);
    expect(await get("/elements/iasp-editor.js")).toMatchObject({ status: 200, type: "text/javascript; charset=utf-8", text: "script" });
  });

  it("can fail in any way without an error here", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const answering = (status: number, body: string) => listen(http.createServer((_, res) => void res.writeHead(status).end(body)));
    const problem = async (address: string | null) => ((await iaspAt(address, 200).preview("a", { stage: null, csl: null, bibtex_content: null, credit: null })) as { problem: string }).problem;
    expect(await problem(null)).toContain("isn't set up");
    expect(await problem("http://127.0.0.1:1")).toContain("can't be reached");
    expect(await problem(await listen(http.createServer(() => {})))).toContain("can't be reached");
    expect(await problem(await answering(422, '{"error":"Too deep."}'))).toBe("iasp-mcp answered: Too deep.");
    expect(await problem(await answering(500, "<html>"))).toBe("iasp-mcp failed to answer.");
    for (const odd of ["null", "[]", "x", '{"html":1}', '{"html":"","issues":[null],"warnings":[]}']) expect(await problem(await answering(200, odd)), odd).toContain("can't be read");
    expect((await get("/elements/iasp-editor.js")).status).toBe(502);
  });
});
