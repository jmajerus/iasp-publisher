import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type DB, openDb } from "../src/db.js";
import type { GhostPost, Iasp } from "../src/iasp.js";
import { savePiece } from "../src/pieces.js";
import { chooseMain, countPublished, listPublications, placesOf, recordPublication } from "../src/publications.js";
import { decide, type GhostDraft, listReviews, recordReview } from "../src/reviews.js";
import { createServer } from "../src/server.js";
import { signedInAs } from "./signed-in.js";

const KEY = "k".repeat(64);
const PAGE = "/pieces/tides/publishing";
const ana = { name: "Ana", kind: "person" } as const;
const sha = (n: number) => String(n).repeat(64);
const draft = (n: number, id = "p1"): GhostDraft => ({
  id, title: "Tides", preview_url: "https://e.example/p/1/", editor_url: "https://e.example/ghost/1", url_when_published: "https://e.example/tides/",
  rendered_sha256: sha(n), details: { title: "Tides", excerpt: null, tags: ["Sea"] }, iasp: null, warnings: [],
});
const live = (n: number, more: GhostPost = {}) => ({ answer: { status: "published", title: "Tides", custom_excerpt: null, tags: [{ name: "Sea" }], url: "https://e.example/tides/", body_sha256: sha(n), ...more } });

const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));
let db: DB;
let base: string;
let person: string | null;
const iasp = { preview: vi.fn<Iasp["preview"]>(), compare: vi.fn<Iasp["compare"]>(), element: vi.fn<Iasp["element"]>(), saveDraft: vi.fn<Iasp["saveDraft"]>(), post: vi.fn<Iasp["post"]>() };

const start = async (ghostDrafts: boolean, byHand: string[]) => {
  const server = createServer(db, { site: "essay", agentKey: KEY, appKeys: [], targets: [], iaspMcp: null, provenanceMcp: null, ghostDrafts, ghostPublishKey: null, byHand }, signedInAs(() => person), iasp);
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
const read = (text: string) => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
const get = async (path: string, headers = {}) => {
  const res = await fetch(base + path, { headers });
  return { status: res.status, text: read(await res.text()) };
};
const post = async (fields: Record<string, string>, origin = base) => {
  const res = await fetch(base + PAGE, { method: "POST", redirect: "manual", headers: { origin }, body: new URLSearchParams(fields) });
  return { status: res.status, text: read(await res.text()) };
};
const save = (source: string, base_version: string | null) => {
  const result = savePiece(db, "tides", { source, base_version }, ana, []);
  if (result.result !== "saved") throw new Error(result.result);
  return result.version;
};
const approve = (version: string, ghost: GhostDraft | null = null) => decide(db, "tides", recordReview(db, "tides", version, ghost, ana), "approved", null, "Ana");
const place = (destination: string) => placesOf(db, "tides", ["Ghost", "Substack"]).find((p) => p.destination === destination)!;
const seen = (destination: string) => String(place(destination).record ?? "");
const count = () => listPublications(db, "tides").length;
const publish = (version: string, url = "https://ana.substack.example/p/tides", more = {}) => post({ do: "publish", to: "Substack", version, url, seen: seen("Substack"), ...more });

let first: string;
beforeEach(async () => {
  db = openDb(":memory:");
  person = "Ana";
  for (const f of Object.values(iasp)) f.mockReset().mockResolvedValue({ problem: "iasp-mcp can't be reached right now." });
  first = save("# Tides\n", null);
  await start(true, ["Substack"]);
});

describe("publishing by hand", () => {
  it("goes from not published to up to date to behind, and back", async () => {
    expect((await get(PAGE)).text).toContain("No version is approved yet");
    expect((await publish(first)).text).toContain("That version isn't approved");
    approve(first);
    const page = await get(PAGE);
    for (const shown of ["Not published.", `${PAGE}/text?version=${first}`, "Record version 1 as published"]) expect(page.text).toContain(shown);
    expect((await publish(first, " https://ana.substack.example/p/tides ")).status).toBe(303);
    expect(place("Substack")).toMatchObject({ state: "current", version: first, url: "https://ana.substack.example/p/tides", recorded_by: "Ana", main: true });
    expect((await get(PAGE)).text).toContain("Up to date.");

    const second = save("# Tides 2\n", first);
    expect(place("Substack").state).toBe("current"); // what isn't approved puts nothing behind
    expect((await get("/")).text).not.toContain("Behind where published");
    approve(second);
    expect(place("Substack").state).toBe("behind");
    expect((await get("/")).text).toContain("an earlier approved version is on Substack");
    expect((await get(PAGE)).text).toContain(`/pieces/tides/changes?version=${second}&from=${first}`);
    expect((await publish(second)).status).toBe(303);
    expect([place("Substack").state, count()]).toEqual(["current", 2]);

    expect((await post({ do: "down", to: "Substack", seen: seen("Substack") })).status).toBe(303);
    expect(place("Substack")).toMatchObject({ state: "not published", version: null, url: null, main: false });
    expect((await post({ do: "down", to: "Substack", seen: seen("Substack") })).text).toContain("isn't published there");
    expect((await get(PAGE)).text).toContain("Taken down");
  });

  it("takes an address of the web only, for a place the site has", async () => {
    approve(first);
    for (const url of ["", "tides", "javascript:alert(1)", "ftp://a.example/", `https://a.example/${"x".repeat(2_000)}`]) expect((await publish(first, url)).status, url).toBe(400);
    for (const to of ["Medium", "Ghost", "substack", ""]) expect((await publish(first, "https://a.example/", { to })).status, to).toBe(400);
    expect(count()).toBe(0);
  });

  it("records nothing over what the person didn't see", async () => {
    approve(first);
    const old = seen("Substack");
    await publish(first);
    for (const fields of [{ do: "publish", url: "https://other.example/", version: first }, { do: "down" }]) {
      const got = await post({ to: "Substack", seen: old, ...fields } as Record<string, string>);
      expect([got.status, got.text.includes("after you opened the page")]).toEqual([409, true]);
    }
    // The button pressed twice.
    expect((await publish(first, undefined, { seen: old })).status).toBe(303);
    expect(count()).toBe(1);
  });

  it("still shows a place that left the settings while the piece is there", async () => {
    approve(first);
    await publish(first);
    await start(true, []);
    expect((await get(PAGE)).text).toContain("isn't in the site's settings any more");
    expect((await post({ do: "down", to: "Substack", seen: seen("Substack") })).status).toBe(303);
    expect((await get(PAGE)).text).not.toContain("<h2>Substack</h2>");
    await start(false, []);
    expect((await get(PAGE)).text).toContain("has no places to publish to");
  });
});

describe("the finished text", () => {
  it("is of an approved version, and names the main address", async () => {
    iasp.preview.mockResolvedValue({ answer: { html: "<p>The text.</p>", issues: [], warnings: [] } });
    for (const path of ["", `?version=${first}`, "?version=x"]) expect((await get(`${PAGE}/text${path}`)).status, path).toBe(404);
    approve(first);
    const second = save("# Not yet\n", first);
    const { status, text } = await get(`${PAGE}/text`);
    expect(status).toBe(200);
    for (const shown of ["The finished text of version 1", 'srcdoc="<p>The text.</p>"', "/scripts/finished.js"]) expect(text).toContain(shown);
    expect(text).not.toContain("main address");
    expect(iasp.preview).toHaveBeenCalledWith("# Tides\n", expect.objectContaining({ version: first }));
    expect((await get(`${PAGE}/text?version=${second}`)).status).toBe(404);
    await publish(first);
    expect((await get(`${PAGE}/text`)).text).toContain("main address is https://ana.substack.example/p/tides, on Substack");
    const script = await fetch(`${base}/scripts/finished.js`);
    expect([script.status, script.headers.get("content-type")]).toEqual([200, "text/javascript; charset=utf-8"]);
  });
});

describe("recording what Ghost has", () => {
  const ghost = () => post({ do: "ghost" });

  it("finds the version and the address, and that it was unpublished", async () => {
    expect((await ghost()).text).toContain("no post in Ghost yet");
    approve(first, draft(1));
    iasp.post.mockResolvedValue({ answer: { status: "draft" } });
    expect((await ghost()).text).toContain("still a draft in Ghost");
    iasp.post.mockResolvedValue(live(1));
    expect((await ghost()).status).toBe(303);
    expect(iasp.post).toHaveBeenLastCalledWith("p1");
    expect(place("Ghost")).toMatchObject({ state: "current", version: first, url: "https://e.example/tides/", changed: [], main: true });
    expect((await ghost()).status).toBe(303); // nothing new
    expect(count()).toBe(1);
    expect((await post({ do: "down", to: "Ghost", seen: seen("Ghost") })).status).toBe(400); // Ghost itself says it
    iasp.post.mockResolvedValue({ answer: { status: "draft" } });
    expect((await ghost()).status).toBe(303);
    expect([place("Ghost").state, count()]).toEqual(["not published", 2]);
  });

  it("says what was changed there", async () => {
    approve(first, draft(1));
    for (const [more, changed] of [[{ body_sha256: sha(9) }, ["text"]], [{ body_sha256: null }, ["text"]], [{ title: "Tide" }, ["title"]], [{ custom_excerpt: "So.", tags: [] }, ["excerpt", "tags"]]] as [GhostPost, string[]][]) {
      iasp.post.mockResolvedValue(live(1, more));
      await ghost();
      expect(place("Ghost")).toMatchObject({ version: first, changed });
      expect((await get(PAGE)).text).toContain(`changed in Ghost after it was sent: ${changed.join(", ")}.`);
    }
    iasp.post.mockResolvedValue(live(1));
    await ghost();
    expect(place("Ghost").changed).toEqual([]);
  });

  it("says what couldn't be compared, instead of that it is the same", async () => {
    approve(first, { ...draft(1), details: null });
    iasp.post.mockResolvedValue(live(1));
    expect((await ghost()).status).toBe(303);
    expect(place("Ghost")).toMatchObject({ state: "current", changed: [], unchecked: ["title", "excerpt", "tags"] });
    expect((await get(PAGE)).text).toContain("isn't known: title, excerpt, tags.");
    recordReview(db, "tides", first, draft(1), ana);
    await ghost();
    expect(place("Ghost")).toMatchObject({ changed: [], unchecked: [] });
    iasp.post.mockResolvedValue(live(1, { tags: undefined, body_sha256: sha(9) }));
    await ghost();
    expect(place("Ghost")).toMatchObject({ changed: ["text"], unchecked: ["title", "excerpt", "tags"] });
    expect(count()).toBe(3);
  });

  it("knows an earlier version by its text, and one that nobody approved", async () => {
    approve(first, draft(1));
    const second = save("# Tides 2\n", first);
    recordReview(db, "tides", second, draft(2), ana);
    iasp.post.mockResolvedValue(live(2));
    await ghost();
    expect(place("Ghost")).toMatchObject({ state: "not approved", version: second });
    expect((await get(PAGE)).text).toContain("Published without approval.");
    iasp.post.mockResolvedValue(live(1));
    await ghost();
    expect(place("Ghost")).toMatchObject({ state: "current", version: first, changed: [] });
    // The earlier text, under the title that the later version gave the post.
    recordReview(db, "tides", second, { ...draft(2), details: { title: "Tides 2", excerpt: null, tags: ["Sea"] } }, ana);
    iasp.post.mockResolvedValue(live(1, { title: "Tides 2" }));
    await ghost();
    expect(place("Ghost")).toMatchObject({ state: "current", version: first, changed: ["title"] });
    iasp.post.mockResolvedValue(live(1));
    // Another post had the same text before this one was made.
    recordReview(db, "tides", second, draft(3, "p2"), ana);
    await ghost();
    expect(place("Ghost")).toMatchObject({ state: "not approved", version: second, changed: ["text"] });
  });

  it("records nothing from an answer that doesn't say", async () => {
    approve(first, draft(1));
    iasp.post.mockResolvedValue(live(1));
    await ghost();
    for (const got of [{ problem: "Down." }, { answer: {} }, { answer: { status: "odd" } }, live(1, { url: undefined }), live(1, { body_sha256: undefined }), live(1, { url: "javascript:x" })]) {
      iasp.post.mockResolvedValue(got);
      const answer = await ghost();
      expect([answer.status, answer.text.includes("Nothing was recorded.")], JSON.stringify(got)).toEqual([409, true]);
    }
    expect([place("Ghost").state, count()]).toEqual(["current", 1]);
    iasp.post.mockResolvedValue({ answer: { outcome: "not in Ghost" } });
    await ghost();
    expect(place("Ghost").state).toBe("not published");
    for (const [status, said] of [["scheduled", "at the time that was set"], ["sent", "by email only"]]) {
      iasp.post.mockResolvedValue({ answer: { status } });
      expect((await ghost()).text).toContain(said);
    }
    await start(false, ["Substack"]);
    expect((await ghost()).status).toBe(400);
  });

  it("is taken down by a send, which only a post that isn't public takes", async () => {
    approve(first, draft(1));
    iasp.post.mockResolvedValue(live(1));
    await ghost();
    const second = save("# Tides 2\n", first);
    const send = () => fetch(`${base}/pieces/tides/review`, { method: "POST", redirect: "manual", headers: { origin: base }, body: new URLSearchParams({ do: "send", version: second }) });
    iasp.saveDraft.mockResolvedValue({ problem: "iasp-mcp answered: the post is published." });
    expect((await send()).status).toBe(409);
    expect(place("Ghost").state).toBe("current");
    iasp.saveDraft.mockResolvedValue({ answer: draft(2) });
    expect((await send()).status).toBe(303);
    expect([place("Ghost").state, count()]).toEqual(["not published", 2]);
  });
});

describe("the main address", () => {
  it("is the first place, until a person chooses another or it is taken down", async () => {
    approve(first, draft(1));
    await publish(first);
    iasp.post.mockResolvedValue(live(1));
    await post({ do: "ghost" });
    expect([place("Substack").main, place("Ghost").main]).toEqual([true, false]);
    expect((await post({ do: "main", to: "Ghost" })).status).toBe(303);
    expect([place("Substack").main, place("Ghost").main]).toEqual([false, true]);
    expect((await post({ do: "main", to: "Medium" })).status).toBe(409);
    iasp.post.mockResolvedValue({ answer: { status: "draft" } });
    await post({ do: "ghost" });
    expect([place("Substack").main, place("Ghost").main]).toEqual([true, false]);
    iasp.post.mockResolvedValue(live(1));
    await post({ do: "ghost" });
    expect(place("Ghost").main).toBe(true); // it was chosen
  });

  it("passes to the place where it has been without a break the longest", () => {
    approve(first);
    for (const [to, url] of [["A", "https://a.example/"], ["B", "https://b.example/"], ["A", null], ["A", "https://a.example/2"]] as const) recordPublication(db, "tides", to, url && { version: first, url }, "Ana");
    expect(placesOf(db, "tides", []).filter((p) => p.main).map((p) => p.destination)).toEqual(["B"]);
  });
});

describe("who can record", () => {
  it("is a signed-in person, from this site's own form", async () => {
    approve(first, draft(1));
    await publish(first);
    iasp.post.mockResolvedValue({ answer: { outcome: "not in Ghost" } });
    const attempts: Record<string, string>[] = [{ do: "ghost" }, { do: "down", to: "Substack", seen: seen("Substack") }, { do: "main", to: "Substack" }];
    for (const fields of attempts) expect((await post(fields, "http://other.example")).status).toBe(403);
    expect((await post({ do: "x" })).status).toBe(400);
    person = null;
    for (const fields of attempts) expect((await post(fields)).status).toBe(401);
    for (const path of [PAGE, `${PAGE}/text`, "/scripts/finished.js"]) expect((await get(path)).status, path).toBe(401);
    const key = { authorization: `Bearer ${KEY}` };
    for (const path of ["publishing", "publish"]) expect((await fetch(`${base}/api/agent/pieces/tides/${path}`, { method: "POST", headers: { ...key, "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    expect(count()).toBe(1);
    // An agent can read it.
    expect(JSON.parse((await get("/api/agent/pieces/tides", key)).text).published).toEqual([
      { destination: "Ghost", state: "not published", version: null, url: null, main: false, post_id: "p1" },
      { destination: "Substack", state: "current", version: first, url: "https://ana.substack.example/p/tides", main: true },
    ]);
  });

  it("can't change or remove what was recorded", () => {
    approve(first);
    recordPublication(db, "tides", "A", { version: first, url: "https://a.example/" }, "Ana");
    recordPublication(db, "tides", "B", { version: first, url: "https://b.example/" }, "Ana");
    chooseMain(db, "tides", "B", "Ana");
    for (const table of ["publications", "main_places"]) {
      expect(() => db.exec(`UPDATE ${table} SET destination = 'x'`)).toThrow("never changes");
      expect(() => db.exec(`DELETE FROM ${table}`)).toThrow("never deleted");
      expect(() => db.exec(`INSERT OR REPLACE INTO ${table} SELECT * FROM ${table}`)).toThrow("never replaced");
    }
  });

  it("finds the page for a piece that there is", async () => {
    for (const path of ["/pieces/none/publishing", "/pieces/none/publishing/text", "/pieces/A/publishing"]) expect((await get(path)).status, path).toBe(404);
    expect(listReviews(db, "tides")).toEqual([]);
  });
});

it("counts the pieces that are public somewhere", () => {
  const version = Object.fromEntries(["moons", "winds"].map((name) => [name, (savePiece(db, name, { base_version: null, source: "One." }, { name: "Ana", kind: "person" }) as { version: string }).version]));
  const record = (piece: string, to: string, url: string | null) => recordPublication(db, piece, to, url === null ? null : { version: version[piece], url }, "Ana");
  const before = countPublished(db);
  record("moons", "A", "https://a.example/");
  record("moons", "B", "https://b.example/");
  record("winds", "A", "https://a.example/winds");
  expect(countPublished(db)).toBe(before + 2);
  record("winds", "A", null);
  record("moons", "A", null);
  expect(countPublished(db)).toBe(before + 1);
});
