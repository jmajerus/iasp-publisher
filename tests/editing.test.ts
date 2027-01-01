import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { withLineBreaksOf } from "../src/editing.js";
import type { Iasp } from "../src/iasp.js";
import { currentVersion, listVersions, MAX_SOURCE, type SaveRequest, savePiece } from "../src/pieces.js";
import { createServer } from "../src/server.js";
import { signedInAs } from "./signed-in.js";

const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));

let db: DB;
let port: number;
let person: string | null;
const iasp = { preview: vi.fn<Iasp["preview"]>(), compare: vi.fn<Iasp["compare"]>(), element: vi.fn<Iasp["element"]>(), saveDraft: vi.fn<Iasp["saveDraft"]>(), post: vi.fn<Iasp["post"]>() };

const save = (piece: string, request: SaveRequest) => {
  const result = savePiece(db, piece, request, { name: "agent through claude.ai", kind: "agent" }, ["catalogue"]);
  if (result.result !== "saved") throw new Error(result.result);
  return result.version;
};
const start = async (targets = ["catalogue"]) => {
  const server = createServer(db, { site: "essay", agentKey: null, appKeys: [], targets, iaspMcp: null, provenanceMcp: null, ghostDrafts: false, byHand: [], ghostPublishKey: null }, signedInAs(() => person), iasp).listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  port = (server.address() as AddressInfo).port;
};
// Not fetch: it doesn't let a test say where a request comes from.
const ask = (method: string, path: string, body = "", headers: http.OutgoingHttpHeaders = {}) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request({ port, host: "127.0.0.1", method, path, headers }, async (res) => {
      let text = "";
      for await (const chunk of res.setEncoding("utf8")) text += chunk;
      resolve({ status: res.statusCode!, headers: res.headers, text });
    });
    req.on("error", reject).end(body);
  });
const FROM_HERE = { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" };
/** As a browser sends the form: every field, with CR LF for each line break. */
const send = (path: string, fields: Record<string, string>, headers: http.OutgoingHttpHeaders = FROM_HERE) =>
  ask("POST", path, new URLSearchParams(Object.entries({ do: "save", base_version: "", source: "", for_kind: "", for_id: "", stage: "", csl: "", bibtex_content: "", ...fields }).map(([k, v]) => [k, v.replace(/\r\n?|\n/g, "\r\n")])).toString(), headers);

const read = (text: string) => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
const field = (text: string, name: string) => read(new RegExp(`<textarea name="${name}"[^>]*>\\n([\\s\\S]*?)</textarea>`).exec(text)?.[1] ?? new RegExp(`name="${name}" value="([^"]*)"`).exec(text)![1]);

beforeEach(async () => {
  db = openDb(":memory:");
  person = "Ana";
  for (const f of Object.values(iasp)) f.mockReset().mockResolvedValue({ problem: "iasp-mcp can't be reached right now." });
  await start();
});

describe("starting a piece", () => {
  it("saves it as the person who is signed in, with its details", async () => {
    expect((await ask("GET", "/new")).status).toBe(200);
    const sent = await send("/new", { name: "tides", source: "# Tides\n\nNew.\n", for_kind: "catalogue", for_id: "sea", stage: "draft", csl: " apa ", bibtex_content: "@book{a,\n}", saved_by: "Ben" });
    expect([sent.status, sent.headers.location]).toEqual([303, "/pieces/tides"]);
    expect(currentVersion(db, "tides")).toMatchObject({
      source: "# Tides\n\nNew.\n", saved_by: "Ana", saver_kind: "person", for: { kind: "catalogue", id: "sea" }, stage: "draft", csl: "apa", bibtex_content: "@book{a,\n}", credit: null,
    });
  });

  it("gives the form back with the text in it when that can't be", async () => {
    save("tides", { base_version: null, source: "Theirs." });
    const bad: [Record<string, string>, number, string][] = [
      [{ name: "tides" }, 409, "a piece named 'tides' already"],
      [{ name: "Not A Name" }, 400, "can't name a piece"],
      [{ name: "" }, 400, "can't name a piece"],
      [{ name: "winds", for_kind: "catalogue" }, 400, "or neither"],
      [{ name: "winds", for_kind: "lesson", for_id: "a" }, 400, "for a catalogue"],
      [{ name: "winds", csl: "../x" }, 400, "can't be a path"],
      [{ name: "winds", stage: "other" }, 400, "The stage is"],
    ];
    for (const [fields, status, reason] of bad) {
      const got = await send("/new", { source: "Mine <b>.\n", ...fields });
      expect([got.status, read(got.text).includes(reason)], reason).toEqual([status, true]);
      expect(field(got.text, "source"), reason).toBe("Mine <b>.\n");
    }
    expect(read((await send("/new", { name: "winds", source: " \n" })).text)).toContain("no text to save");
    expect(currentVersion(db, "winds")).toBeNull();
    expect(currentVersion(db, "tides")!.source).toBe("Theirs.");
  });

  it("offers no target where pieces are for nothing", async () => {
    await start([]);
    expect((await ask("GET", "/new")).text).not.toContain("for_kind");
    expect((await send("/new", { name: "post", source: "x" })).status).toBe(303);
  });
});

describe("changing a piece", () => {
  it("saves a version after the one the form had, and leaves what wasn't changed as it was", async () => {
    const credit = { contributors: ["Ana"] };
    const first = save("tides", { base_version: null, source: "\nOne.\n", for: { kind: "catalogue", id: "sea" }, bibtex_content: "@book{a,\r\n}" });
    const second = (savePiece(db, "tides", { base_version: first, credit }, { name: "Ana", kind: "person" }) as { version: string }).version;
    const form = await ask("GET", "/pieces/tides/edit");
    expect(field(form.text, "source")).toBe("\nOne.\n");
    const fields = Object.fromEntries(["base_version", "source", "for_id", "bibtex_content"].map((k) => [k, field(form.text, k)]));
    expect(fields.base_version).toBe(second);
    expect((await send("/pieces/tides/edit", { ...fields, for_kind: "catalogue" })).text).toContain("Nothing has changed");
    expect((await send("/pieces/tides/edit", { ...fields, for_kind: "catalogue", source: "\nTwo.\n" })).status).toBe(303);
    expect(currentVersion(db, "tides")).toMatchObject({ number: 3, source: "\nTwo.\n", for: { kind: "catalogue", id: "sea" }, bibtex_content: "@book{a,\r\n}", credit, saved_by: "Ana" });
    expect((await send("/pieces/tides/edit", { base_version: currentVersion(db, "tides")!.version, source: "\nTwo.\n" })).status).toBe(303);
    expect(currentVersion(db, "tides")).toMatchObject({ for: null, bibtex_content: null, credit });
  });

  it("never replaces what someone else saved in between without showing it", async () => {
    const first = save("tides", { base_version: null, source: "One.\n" });
    const second = save("tides", { base_version: first, source: "Theirs.\n", csl: "apa" });
    iasp.compare.mockResolvedValue({ answer: { changes: [] } });
    const refused = await send("/pieces/tides/edit", { base_version: first, source: "Mine.\n" });
    expect(refused.status).toBe(409);
    expect(listVersions(db, "tides")).toHaveLength(2);
    expect(iasp.compare).toHaveBeenCalledWith("Theirs.\n", "Mine.\n", null);
    expect(read(refused.text)).toContain("agent through claude.ai saved version 2 after you started");
    expect(refused.text).toContain("<pre>apa</pre>");
    expect([field(refused.text, "source"), field(refused.text, "base_version")]).toEqual(["Mine.\n", second]);
    // Having seen it, the person can save. A third save in between is caught again.
    expect((await send("/pieces/tides/edit", { base_version: second, source: "Both.\n", csl: "apa" })).status).toBe(303);
    expect((await send("/pieces/tides/edit", { base_version: second, source: "Late.\n" })).status).toBe(409);
    expect((await send("/pieces/tides/edit", { base_version: "9-x", source: "Lost.\n" })).status).toBe(409);
    expect(currentVersion(db, "tides")).toMatchObject({ number: 3, source: "Both.\n" });
  });

  it("previews the text without saving it, and saves without iasp-mcp", async () => {
    const kept = { bibtex_content: "@b{c}", credit: { contributors: ["Ana"] } };
    const first = (savePiece(db, "tides", { base_version: null, source: "One.\n", csl: "x", ...kept }, { name: "Ana", kind: "person" }) as { version: string }).version;
    iasp.preview.mockResolvedValueOnce({ answer: { html: "<p>Seen</p>", issues: [{ severity: "warning", code: "x", line: 1, message: "Look" }], warnings: [] } });
    const seen = await send("/pieces/tides/edit", { do: "preview", base_version: first, source: "Two.\n", stage: "draft", bibtex_content: "@b{c}" });
    expect(iasp.preview).toHaveBeenCalledWith("Two.\n", expect.objectContaining({ ...kept, stage: "draft", csl: null }));
    expect([seen.status, read(seen.text).includes("<p>Seen</p>"), seen.text.includes("Look"), field(seen.text, "source")]).toEqual([200, true, true, "Two.\n"]);
    expect(listVersions(db, "tides")).toHaveLength(1);
    expect(read((await send("/pieces/tides/edit", { do: "preview", base_version: first, source: "Two.\n" })).text)).toContain("There is no preview");
    expect((await send("/pieces/tides/edit", { base_version: first, source: "Two.\n" })).status).toBe(303);
  });

  it("takes the longest source there can be", async () => {
    const source = "é".repeat(MAX_SOURCE);
    expect((await send("/new", { name: "long", source })).status).toBe(303);
    expect(currentVersion(db, "long")!.source).toBe(source);
    expect((await send("/new", { name: "longer", source: `${source}x` })).status).toBe(400);
    expect((await send("/new", { name: "longer", source: "é".repeat(2_000_000) })).status).toBe(413);
  });
});

it("saves only from this site's own form, by a person", async () => {
  const first = save("tides", { base_version: null, source: "One.\n" });
  const fields = { name: "winds", base_version: first, source: "x" };
  for (const path of ["/new", "/pieces/tides/edit"]) {
    for (const from of ["cross-site", "same-site", "none", undefined]) {
      expect((await send(path, fields, { "content-type": FROM_HERE["content-type"], ...(from && { "sec-fetch-site": from }) })).status, `${path} ${from}`).toBe(403);
    }
    expect((await send(path, fields, { ...FROM_HERE, "content-type": "text/plain" })).status).toBe(400);
    expect((await ask("PUT", path, "", FROM_HERE)).status).toBe(405);
  }
  person = null;
  for (const path of ["/new", "/pieces/tides/edit"]) {
    expect((await ask("GET", path)).status).toBe(401);
    expect((await send(path, fields)).status).toBe(401);
  }
  expect([listVersions(db, "tides").length, currentVersion(db, "winds")]).toEqual([1, null]);
});

it("puts back the line breaks that a browser changed", () => {
  const cases: [before: string, sent: string, stored: string][] = [
    ["a\nb\n", "a\r\nb\r\n", "a\nb\n"],
    ["a\nb\n", "a\r\nc\r\n", "a\nc\n"],
    ["a\r\nb\r\n", "a\r\nc\r\n", "a\r\nc\r\n"],
    ["a\r\nb\n", "a\r\nb\r\n", "a\r\nb\n"],
    ["a\r\nb\n", "a\r\nc\r\n", "a\nc\n"],
    ["a\rb\r\n", "a\r\nb\r\n", "a\rb\r\n"],
    ["", "a\r\nb", "a\nb"],
    ["a", "a\r\nb", "a\nb"],
  ];
  for (const [before, sent, stored] of cases) expect(withLineBreaksOf(before, sent), JSON.stringify([before, sent])).toBe(stored);
});
