import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { currentVersion, listVersions, MAX_SOURCE, type SaveRequest, savePiece } from "../src/pieces.js";
import { createServer } from "../src/server.js";
import { workingOn } from "../src/working.js";
import { edit, readLink } from "../tools/iasp-edit.mjs";
import { signedInAs } from "./signed-in.js";

const iasp = { preview: async () => ({ problem: "No." }), compare: async () => ({ problem: "No." }), element: async () => ({ problem: "No." }), saveDraft: async () => ({ problem: "No." }), post: async () => ({ problem: "No." }) };
let db: DB;
let server: http.Server;
let origin: string;
let person: string | null;
const listen = async (port = 0) => {
  server = createServer(db, { site: "essay", agentKey: null, appKeys: [], targets: [], iaspMcp: null, provenanceMcp: null, ghostDrafts: false, byHand: [], ghostPublishKey: null }, signedInAs(() => person), iasp).listen(port, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const stop = async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
};
beforeEach(async () => {
  db = openDb(":memory:");
  person = "Ana";
  await listen();
});
afterEach(stop);

const save = (piece: string, request: SaveRequest) => (savePiece(db, piece, request, { name: "claude", kind: "agent" }) as { version: string }).version;
const json = async (method: string, path: string, body?: object, headers = { "sec-fetch-site": "same-origin" }) => {
  const res = await fetch(origin + path, { method, headers: { ...headers, ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });
  return { status: res.status, ...((await res.json()) as object) } as { status: number } & Record<string, any>;
};
const begin = async (piece: string, source: string, base_version = "") => {
  const { id } = await json("POST", "/working", { piece, base_version, source });
  return { id: id as string, at: `/api/working/${id}` };
};
const submit = async (path: string, fields: Record<string, string>) => {
  const res = await fetch(origin + path, { method: "POST", redirect: "manual", headers: { "sec-fetch-site": "same-origin" }, body: new URLSearchParams({ do: "save", base_version: "", source: "", ...fields }) });
  return { status: res.status, location: res.headers.get("location") };
};
const pageAt = async (path: string) => {
  const res = await fetch(origin + path, { redirect: "manual" });
  const text = await res.text();
  const value = (name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(text)?.[1];
  return { location: res.headers.get("location"), text, working: value("working"), base: value("base_version"), name: value("name"), source: /<textarea name="source"[^>]*>\n([\s\S]*?)<\/textarea>/.exec(text)?.[1] };
};

describe("text that is written in an editor", () => {
  it("is replaced by each save there, and is a version only when a person saves one", async () => {
    const first = save("tides", { base_version: null, source: "One.\r\n" });
    const { id, at } = await begin("tides", "One.\n", first);
    // The browser's line breaks aren't the text's.
    expect(await json("GET", at)).toMatchObject({ status: 200, piece: "tides", revision: 1, source: "One.\r\n", linked: false, unsaved: false });
    expect(await json("PUT", `${at}?helper=1`, { source: "Two.\r\n", revision: 1 })).toMatchObject({ status: 200, revision: 2, linked: true, unsaved: true });
    const same = await json("GET", `${at}?since=2`);
    expect([same.status, "source" in same]).toEqual([200, false]);
    expect(listVersions(db, "tides")).toHaveLength(1);

    expect(await pageAt("/pieces/tides/edit")).toMatchObject({ working: id, base: first, source: "Two.\n".replace("\n", "&#13;\n") });
    expect((await pageAt("/")).text).toContain("Being written in Typora");
    const saved = await submit("/pieces/tides/edit", { working: id, base_version: first, source: "Two.\r\n" });
    expect(saved).toEqual({ status: 303, location: "/pieces/tides/edit" });
    const second = currentVersion(db, "tides")!;
    expect(second).toMatchObject({ number: 2, source: "Two.\r\n", saved_by: "Ana" });
    // The same text goes on, from the new version.
    expect(await json("GET", at)).toMatchObject({ revision: 2, unsaved: false });
    expect(await pageAt("/pieces/tides/edit")).toMatchObject({ working: id, base: second.version });
    expect((await pageAt("/")).text).not.toContain("Being written in Typora");
  });

  it("starts a new piece, which has its name from the start", async () => {
    const { id, at } = await begin("winds", "");
    await json("PUT", at, { source: "# Winds\n", revision: 1 });
    expect((await pageAt("/")).text).toContain('<a href="/new?name=winds">Winds</a>');
    expect(await pageAt("/new?name=winds")).toMatchObject({ working: id, name: "winds", source: "# Winds\n" });
    expect(currentVersion(db, "winds")).toBeNull();
    expect((await submit("/new?name=winds", { name: "winds", working: id, source: "# Winds\n" })).location).toBe("/pieces/winds/edit");
    expect((await pageAt("/new?name=winds")).location).toBe("/pieces/winds/edit");
  });

  it("never loses what was written to a newer version or another window", async () => {
    const first = save("tides", { base_version: null, source: "One.\n" });
    const { id, at } = await begin("tides", "One.\n", first);
    expect(await json("PUT", at, { source: "Mine.\n", revision: 1 })).toMatchObject({ status: 200 });
    expect(await json("PUT", at, { source: "Late.\n", revision: 1 })).toMatchObject({ status: 409, revision: 2, source: "Mine.\n" });
    expect(await json("POST", "/working", { piece: "tides", base_version: first, source: "One.\n" })).toMatchObject({ status: 409 });
    save("tides", { base_version: first, source: "Theirs.\n" });
    const shown = await pageAt("/pieces/tides/edit");
    expect(shown).toMatchObject({ working: id, base: first, source: "Mine.\n" });
    expect((await submit("/pieces/tides/edit", { working: id, base_version: first, source: "Mine.\n" })).status).toBe(409);
    expect(workingOn(db, "tides")?.source).toBe("Mine.\n");
    expect(await json("DELETE", at)).toMatchObject({ status: 200 });
    expect((await json("PUT", at, { source: "x", revision: 2 })).status).toBe(404);
    expect(await pageAt("/pieces/tides/edit")).toMatchObject({ working: "", source: "Theirs.\n" });
  });

  it("isn't gone on with when it has nothing new and the piece has", async () => {
    const first = save("tides", { base_version: null, source: "One.\n" });
    const { id, at } = await begin("tides", "One.\n", first);
    expect((await pageAt("/pieces/tides/edit")).working).toBe("");
    await json("GET", `${at}?helper=1`);
    expect((await pageAt("/pieces/tides/edit")).working).toBe(id);
    const second = save("tides", { base_version: first, source: "Theirs.\n" });
    expect(await pageAt("/pieces/tides/edit")).toMatchObject({ working: "", base: second, source: "Theirs.\n" });
    expect((await begin("tides", "Theirs.\n", second)).id).toBeTruthy();
    expect((await json("GET", at)).status).toBe(404);
  });

  it("is refused when it could never be saved", async () => {
    save("tides", { base_version: null, source: "One.\n" });
    for (const [piece, base_version, status] of [["Not A Name", "", 400], ["tides", "9-x", 400], ["tides", "", 409]] as const) {
      expect((await json("POST", "/working", { piece, base_version, source: "x" })).status, piece).toBe(status);
    }
    // The version's own line breaks count, not the browser's shorter ones.
    const long = save("long", { base_version: null, source: "\r\n".repeat(MAX_SOURCE / 2) });
    expect((await json("POST", "/working", { piece: "long", base_version: long, source: `${"\n".repeat(MAX_SOURCE / 2)}x` })).status).toBe(400);
    const { at } = await begin("winds", "");
    expect(await json("PUT", at, { source: "x".repeat(MAX_SOURCE + 1), revision: 1 })).toMatchObject({ status: 400, error: expect.stringContaining("the most") });
    expect((await json("PUT", at, { revision: 1 })).status).toBe(400);
    expect((await json("PATCH", at)).status).toBe(405);
  });

  it("is started by a person on this site's page only", async () => {
    const body = { piece: "winds", base_version: "", source: "" };
    expect((await json("POST", "/working", body, { "sec-fetch-site": "cross-site" })).status).toBe(403);
    person = null;
    expect((await fetch(`${origin}/working`, { method: "POST" })).status).toBe(401);
    expect((await json("GET", "/api/working/winds")).status).toBe(404);
    expect(workingOn(db, "winds")).toBeNull();
  });
});

describe("the program on the person's computer", () => {
  let home: string;
  let notices: string[];
  let launched: string[];
  let running: Promise<string>[];
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "iasp-edit-"));
    [notices, launched, running] = [[], [], []];
  });
  afterEach(async () => {
    db.exec("DELETE FROM working_texts"); // which ends those that still run
    await Promise.all(running);
    rmSync(home, { recursive: true });
  });
  const files = () => readdirSync(join(home, "files/essay")).sort();
  const open = async (at: string, folder = "files") => {
    const before = launched.length;
    const config = { sites: { [origin]: "essay" }, folder: join(home, folder), state: join(home, `${folder}-state`) };
    const ends = edit(`iasp-edit:${origin}${at}`, config, { launch: (f: string) => launched.push(f), notify: (title: string, text: string) => notices.push(`${title}. ${text}`), tickMs: 10 }) as Promise<string>;
    running.push(ends);
    await vi.waitFor(() => expect(launched.length).toBeGreaterThan(before));
    return { ends, file: launched.at(-1)! };
  };
  const arrives = (piece: string, source: string) => vi.waitFor(() => expect(workingOn(db, piece)?.source).toBe(source), { timeout: 3000 });

  it("opens the text in a file, and sends each save of it exactly", async () => {
    const { at } = await begin("tides", "One.\n");
    const { file } = await open(at);
    expect([file, readFileSync(file, "utf8")]).toEqual([join(home, "files/essay/tides.md"), "One.\n"]);
    await vi.waitFor(async () => expect((await json("GET", at)).linked).toBe(true));
    for (const text of ["\uFEFFZwei Übel – 🜁\r\n", "", "Three."]) {
      writeFileSync(file, text);
      await vi.waitFor(async () => expect((await json("GET", at)).source).toBe(text));
    }
    expect(notices).toEqual([]);
  });

  it("keeps what is written while the app is away, and sends it afterwards", async () => {
    const { at } = await begin("tides", "One.\n");
    const { file } = await open(at);
    const port = Number(new URL(origin).port);
    await stop();
    writeFileSync(file, "Two.\n");
    await vi.waitFor(() => expect(notices).toEqual([expect.stringContaining("can't be reached")]));
    writeFileSync(file, "Three.\n");
    await listen(port);
    await arrives("tides", "Three.\n");
    // The text is in the database before the program has the answer that tells it the app is back.
    await vi.waitFor(() => expect(notices).toEqual([expect.stringContaining("can't be reached"), expect.stringContaining("again")]));
  });

  it("goes on with the same file when it is opened again, with what wasn't sent", async () => {
    const { at } = await begin("tides", "One.\n");
    const one = await open(at);
    const two = await open(at);
    expect(await one.ends).toBe("opened again");
    expect(two.file).toBe(one.file);
    writeFileSync(two.file, "Two.\n");
    await arrives("tides", "Two.\n");
    expect([files(), notices]).toEqual([["tides.md"], []]);
  });

  it("never writes over a file, which an editor may still have open", async () => {
    const { at } = await begin("tides", "One.\n");
    const one = await open(at);
    await json("DELETE", at);
    expect(await one.ends).toBe("ended");
    expect(notices[0]).toContain("“tides.md” isn't linked to the app any more");
    writeFileSync(one.file, "Written after that.\n");
    const { file } = await open((await begin("tides", "Newer.\n")).at);
    expect([files(), readFileSync(one.file, "utf8"), readFileSync(file, "utf8")]).toEqual([["tides 2.md", "tides.md"], "Written after that.\n", "Newer.\n"]);
  });

  it("stops, and says so, when the text was changed from another computer", async () => {
    const { at } = await begin("tides", "One.\n");
    const here = await open(at);
    const there = await open(at, "elsewhere");
    writeFileSync(there.file, "There.\n");
    expect(await here.ends).toBe("changed elsewhere");
    writeFileSync(here.file, "Here.\n");
    await arrives("tides", "There.\n");
    expect(notices).toEqual([expect.stringContaining("from another computer")]);
    // Opening it here again gives the other text, next to what was written here.
    expect(readFileSync((await open(at)).file, "utf8")).toBe("There.\n");
    expect(readFileSync(here.file, "utf8")).toBe("Here.\n");
  });

  it("says when the app refuses a text, and sends the next", async () => {
    const { at } = await begin("tides", "One.\n");
    const { file } = await open(at);
    writeFileSync(file, "x".repeat(MAX_SOURCE + 1));
    await vi.waitFor(() => expect(notices).toEqual([expect.stringContaining("the most a piece can have")]));
    writeFileSync(file, "Short.\n");
    await arrives("tides", "Short.\n");
    expect(notices).toHaveLength(1);
  });

  it("takes links from the site's own pages only", () => {
    const sites = { "http://app:8000": "essay" };
    const id = "a".repeat(32);
    expect(readLink(`iasp-edit:http://app:8000/api/working/${id}?x`, sites)).toEqual({ site: "essay", address: `http://app:8000/api/working/${id}` });
    for (const link of ["", "iasp-edit:", `iasp-edit:http://app/api/working/${id}`, `iasp-edit:https://app:8000/api/working/${id}`, `iasp-edit:http://app:8000@bad.example/api/working/${id}`, `iasp-edit:http://app:8000/api/working/../${id}`, "iasp-edit:http://app:8000/new"]) {
      expect(() => readLink(link, sites), link).toThrow();
    }
  });
});
