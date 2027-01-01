import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { type Iasp, iaspAt } from "../src/iasp.js";
import { currentVersion, type SaveRequest, savePiece } from "../src/pieces.js";
import { approvedVersion, decide, type GhostDraft, listReviews, recordReview, stateOf } from "../src/reviews.js";
import { createServer } from "../src/server.js";
import { signedInAs } from "./signed-in.js";

const KEY = "k".repeat(64);
const APP_KEY = "c".repeat(64);
const SHA = "a".repeat(64);
const DRAFT: GhostDraft = {
  id: "p1", title: "Tides", preview_url: "https://essays.example/p/1/", editor_url: "https://essays.example/ghost/#/editor/post/p1", url_when_published: "https://essays.example/tides/",
  rendered_sha256: SHA, details: { title: "Tides", excerpt: null, tags: ["Sea", "#cc-catalogue-sea"] }, iasp: { renderer: "abc" }, warnings: ["Look <here>."],
};
/** The draft as `get_ghost_post` shows it. */
const POST = { status: "draft", title: "Tides", custom_excerpt: null as string | null, tags: [{ name: "Sea" }, { name: "#cc-catalogue-sea" }], body_sha256: SHA as string | null };
const ana = { name: "Ana", kind: "person" } as const;
const agent = { name: "agent through claude.ai", kind: "agent" } as const;

const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));
afterEach(() => vi.restoreAllMocks());
const listen = async (server: http.Server) => {
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
};

let db: DB;
let port: number;
let person: string | null;
const iasp = { preview: vi.fn<Iasp["preview"]>(), compare: vi.fn<Iasp["compare"]>(), element: vi.fn<Iasp["element"]>(), saveDraft: vi.fn<Iasp["saveDraft"]>(), post: vi.fn<Iasp["post"]>() };
const save = (request: SaveRequest, saver: typeof ana | typeof agent = agent) => {
  const result = savePiece(db, "tides", request, saver, ["catalogue"]);
  if (result.result !== "saved") throw new Error(result.result);
  return result.version;
};
const start = async (ghostDrafts: boolean) => (port = await listen(createServer(db, { site: "essay", agentKey: KEY, appKeys: [{ name: "Concept Clusters", key: APP_KEY }], targets: ["catalogue"], iaspMcp: null, provenanceMcp: null, ghostDrafts, byHand: [], ghostPublishKey: null }, signedInAs(() => person), iasp)));
const ask = (method: string, path: string, body = "", headers: http.OutgoingHttpHeaders = {}) =>
  new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = http.request({ port, host: "127.0.0.1", method, path, headers }, async (res) => {
      let text = "";
      for await (const chunk of res.setEncoding("utf8")) text += chunk;
      resolve({ status: res.statusCode!, headers: res.headers, text: text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))) });
    });
    req.on("error", reject).end(body);
  });
const PAGE = "/pieces/tides/review";
const send = (fields: Record<string, string>, from = "same-origin") => ask("POST", PAGE, new URLSearchParams(fields).toString(), { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": from });
const latest = () => String(listReviews(db, "tides")[0].id);
const state = () => stateOf(currentVersion(db, "tides")!.version, listReviews(db, "tides"));

let first: string;
beforeEach(async () => {
  db = openDb(":memory:");
  person = "Ana";
  for (const f of Object.values(iasp)) f.mockReset().mockResolvedValue({ problem: "iasp-mcp can't be reached right now." });
  iasp.saveDraft.mockResolvedValue({ answer: DRAFT });
  iasp.post.mockResolvedValue({ answer: POST });
  first = save({ base_version: null, source: "# Tides\n", for: { kind: "catalogue", id: "sea" } });
  await start(true);
});

describe("a review", () => {
  it("goes from draft to approved, and a new version starts it again", async () => {
    expect((await ask("GET", PAGE)).text).toContain("Draft.");
    const sent = await send({ do: "send", version: first });
    expect([sent.status, sent.headers.location]).toEqual([303, PAGE]);
    expect(iasp.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ source: "# Tides\n", version: first }), null, []);
    const waiting = await ask("GET", PAGE);
    for (const shown of ["In review.", DRAFT.preview_url, DRAFT.editor_url, "Look <here>.", "Ana sent it"]) expect(waiting.text).toContain(shown);
    expect((await ask("GET", "/")).text).toContain("Awaiting review");

    expect((await send({ do: "approve", review: latest() })).status).toBe(303);
    expect((await ask("GET", PAGE)).text).toContain("Ana approved this version");
    expect((await ask("GET", "/")).text).not.toContain("Awaiting review");
    expect([state(), approvedVersion(listReviews(db, "tides"))]).toEqual(["approved", first]);

    const second = save({ base_version: first, source: "# Tides 2\n" });
    expect((await ask("GET", PAGE)).text).toContain(`/pieces/tides/changes?version=${second}&from=${first}`);
    expect([state(), approvedVersion(listReviews(db, "tides"))]).toEqual(["changed since approval", first]);
    await send({ do: "send", version: second });
    expect(iasp.saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ version: second }), "p1", []); // the same post
  });

  it("can ask for changes, and an agent can read them", async () => {
    await send({ do: "send", version: first });
    expect((await send({ do: "changes", review: latest(), note: "  " })).status).toBe(400);
    expect((await send({ do: "changes", review: latest(), note: "x".repeat(5_001) })).status).toBe(400);
    expect(state()).toBe("in review");
    iasp.post.mockResolvedValue({ problem: "Ghost is down." }); // no matter for this
    expect((await send({ do: "changes", review: latest(), note: "Cite <the>\r\nfigure." })).status).toBe(303);
    expect((await ask("GET", PAGE)).text).toContain("Cite <the>\nfigure.");
    const read = await ask("GET", "/api/agent/pieces/tides", "", { authorization: `Bearer ${KEY}` });
    expect(JSON.parse(read.text)).toMatchObject({ version: first, review: { state: "changes requested", approved_version: null, changes_requested: { version: first, note: "Cite <the>\nfigure.", by: "Ana" } } });
  });

  it("keeps the changes asked for in an agent's sight until a version is approved", async () => {
    const review = async () => JSON.parse((await ask("GET", "/api/agent/pieces/tides", "", { authorization: `Bearer ${KEY}` })).text).review;
    expect((await review()).changes_requested).toBeNull();
    await send({ do: "send", version: first });
    await send({ do: "changes", review: latest(), note: "Cite it." });
    const asked = { version: first, note: "Cite it.", by: "Ana", at: expect.any(String) };
    await send({ do: "send", version: first });
    expect(await review()).toEqual({ state: "in review", approved_version: null, changes_requested: asked });
    const second = save({ base_version: first, source: "# Tides 2\n" });
    expect(await review()).toEqual({ state: "draft", approved_version: null, changes_requested: asked });
    await send({ do: "send", version: second });
    await send({ do: "approve", review: latest() });
    expect(await review()).toEqual({ state: "approved", approved_version: second, changes_requested: null });
  });

  it("approves only what the person saw", async () => {
    await send({ do: "send", version: first });
    const seen = latest();
    const refused = async (reason: string, review = seen) => {
      const got = await send({ do: "approve", review });
      expect([got.status, got.text.includes(reason)], reason).toEqual([409, true]);
      expect(approvedVersion(listReviews(db, "tides"))).toBeNull();
    };
    for (const id of ["999", "x", ""]) await refused("no such review", id);
    iasp.post.mockResolvedValueOnce({ answer: { status: "draft", body_sha256: "b".repeat(64) } });
    await refused("edited the text in Ghost");
    iasp.post.mockResolvedValueOnce({ answer: { outcome: "not in Ghost" } });
    await refused("isn't in Ghost any more");
    for (const answer of [{ status: "draft", body_sha256: null }, { status: "draft" }]) {
      iasp.post.mockResolvedValueOnce({ answer });
      await refused("gave no fingerprint");
    }
    iasp.post.mockResolvedValueOnce({ problem: "iasp-mcp can't be reached right now." });
    await refused("can't be checked");
    await send({ do: "send", version: first });
    await refused("sent again");
    const again = latest();
    // Saved while Ghost is being asked: what counts is what there is at the moment of recording.
    iasp.post.mockImplementationOnce(async () => {
      save({ base_version: first, source: "Changed.\n" });
      return { answer: { status: "draft", body_sha256: SHA } };
    });
    await refused("newer version", again);
  });

  it("takes one decision", async () => {
    await send({ do: "send", version: first });
    const both = await Promise.all([send({ do: "approve", review: latest() }), send({ do: "changes", review: latest(), note: "No." })]);
    expect(both.map((r) => r.status).sort()).toEqual([303, 409]);
    expect(db.prepare("SELECT count(*) FROM decisions").pluck().get()).toBe(1);
  });

  it("doesn't approve while the piece is being sent again", async () => {
    await send({ do: "send", version: first });
    const seen = latest();
    let written = () => {};
    const writing = new Promise<void>((started) =>
      iasp.saveDraft.mockImplementationOnce(async () => {
        started();
        await new Promise<void>((r) => (written = r));
        return { answer: DRAFT };
      }),
    );
    const resend = send({ do: "send", version: first });
    await writing;
    const decisions = [send({ do: "approve", review: seen }), send({ do: "changes", review: seen, note: "No." })];
    await new Promise((r) => setTimeout(r, 50));
    const decided = db.prepare("SELECT count(*) FROM decisions").pluck().get();
    written(); // before anything can fail, as later tests' sends would wait for this one
    expect(decided).toBe(0);
    expect((await resend).status).toBe(303);
    for (const got of await Promise.all(decisions)) expect([got.status, got.text.includes("sent again")]).toEqual([409, true]);
    expect(state()).toBe("in review");
  });

  it("is decided by a person, from this site's own form", async () => {
    await send({ do: "send", version: first });
    const attempts: Record<string, string>[] = [{ do: "send", version: first }, { do: "approve", review: latest() }];
    for (const fields of attempts) expect((await send(fields, "cross-site")).status).toBe(403);
    person = null;
    for (const fields of attempts) expect((await send(fields)).status).toBe(401);
    expect((await ask("GET", PAGE)).status).toBe(401);
    const byKey = async (path: string, body: object) => (await ask("POST", `/api/agent/${path}`, JSON.stringify(body), { authorization: `Bearer ${KEY}`, "content-type": "application/json" })).status;
    for (const path of ["pieces/tides/approve", "pieces/tides/review/approve", "pieces/tides/decision"]) expect(await byKey(path, {}), path).toBe(404);
    for (const more of [{ do: "approve" }, { review: Number(latest()), decision: "approved" }]) expect(await byKey("pieces/tides/review", { version: first, sent_by: "x", ...more })).toBe(400);
    for (const headers of [{ authorization: `Bearer ${KEY}` }, {}]) expect((await ask("POST", PAGE, `do=approve&review=${latest()}`, { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin", ...headers })).status).toBe(401);
    expect([listReviews(db, "tides").length, state()]).toEqual([1, "in review"]);
  });
});

describe("sending", () => {
  it("says why when there is no draft, and records nothing", async () => {
    iasp.saveDraft.mockResolvedValue({ problem: "iasp-mcp answered: Ghost already has a post tagged #cc-catalogue-sea: 'Theirs' (draft, id p9)." });
    const got = await send({ do: "send", version: first });
    expect([got.status, got.text.includes("It wasn't sent. iasp-mcp answered: Ghost already has a post")]).toEqual([409, true]);
    expect(listReviews(db, "tides")).toEqual([]);
  });

  it("takes over a post that a person names only when its tag shows that it is this piece's", async () => {
    const name = () => send({ do: "send", version: first, post: " p9 " });
    const others: [Awaited<ReturnType<Iasp["post"]>>, string][] = [
      [{ answer: { status: "draft", for: [{ kind: "catalogue", id: "seas" }, { kind: "puzzle", id: "sea" }] } }, "isn't tagged for the catalogue 'sea'"],
      [{ answer: { status: "draft", for: [] } }, "isn't tagged for"],
      [{ answer: { status: "draft", tags: [{ name: "#cc-catalogue-sea" }] } }, "can't be checked: iasp-mcp is older"],
      [{ answer: { outcome: "not in Ghost" } }, "Ghost has no post with the id p9"],
      [{ problem: "iasp-mcp can't be reached right now." }, "can't be checked. iasp-mcp can't be reached"],
    ];
    for (const [answer, reason] of others) {
      iasp.post.mockResolvedValueOnce(answer);
      const got = await name();
      expect([got.status, got.text.includes(reason)], reason).toEqual([409, true]);
    }
    expect([iasp.saveDraft.mock.calls.length, listReviews(db, "tides").length]).toEqual([0, 0]);
    iasp.post.mockResolvedValueOnce({ answer: { status: "draft", for: [{ kind: "puzzle", id: "x" }, { kind: "catalogue", id: "sea" }] } });
    expect((await name()).status).toBe(303);
    expect(iasp.post).toHaveBeenLastCalledWith("p9");
    expect(iasp.saveDraft).toHaveBeenLastCalledWith(expect.anything(), "p9", []);
  });

  it("doesn't take over a post that may be another piece's", async () => {
    const other = (request: SaveRequest) => {
      const result = savePiece(db, "waves", request, agent, ["catalogue"]);
      if (result.result !== "saved") throw new Error(result.result);
      return result.version;
    };
    iasp.post.mockResolvedValue({ answer: { status: "draft", body_sha256: SHA, for: [{ kind: "catalogue", id: "sea" }] } });
    const waves = (version: string, post: string) => ask("POST", "/pieces/waves/review", new URLSearchParams({ do: "send", version, post }).toString(), { "content-type": "application/x-www-form-urlencoded", "sec-fetch-site": "same-origin" });
    // Its own post keeps the tag when 'tides' is for something else, and 'waves' takes its place.
    await send({ do: "send", version: first });
    save({ base_version: first, for: { kind: "catalogue", id: "moon" } });
    const w = other({ base_version: null, source: "# Waves\n", for: { kind: "catalogue", id: "sea" } });
    iasp.saveDraft.mockClear();
    // p1 was recorded for 'tides'. p7 is of no review, as when a send's answer was lost.
    for (const post of ["p1", "p7"]) {
      const got = await waves(w, post);
      expect([got.status, got.text.includes("may be of the piece 'tides'")], post).toEqual([409, true]);
    }
    // A post that was sent to from another piece, though that one never had this target.
    const w2 = other({ base_version: w, for: { kind: "catalogue", id: "foam" } });
    iasp.post.mockResolvedValue({ answer: { status: "draft", for: [{ kind: "catalogue", id: "foam" }] } });
    expect((await waves(w2, "p1")).text).toContain("may be of the piece 'tides'");
    expect(iasp.saveDraft).not.toHaveBeenCalled();
    expect((await waves(w2, "p7")).status).toBe(303);
  });

  it("can't take over a post for a piece that isn't for anything", async () => {
    expect((await ask("GET", PAGE)).text).toContain('name="post"');
    const second = save({ base_version: first, for: null });
    expect((await ask("GET", PAGE)).text).not.toContain('name="post"');
    const got = await send({ do: "send", version: second, post: "p9" });
    expect([got.status, got.text.includes("isn't for anything"), iasp.saveDraft.mock.calls.length]).toEqual([409, true, 0]);
  });

  it("isn't of a version that the person didn't see", async () => {
    save({ base_version: first, source: "Newer.\n" });
    for (const version of [first, "9-x", ""]) expect((await send({ do: "send", version })).status).toBe(409);
    expect(iasp.saveDraft).not.toHaveBeenCalled();
  });

  it("remembers the post even when a newer version was saved meanwhile", async () => {
    iasp.saveDraft.mockImplementationOnce(async () => {
      save({ base_version: first, source: "Newer.\n" });
      return { answer: DRAFT };
    });
    await send({ do: "send", version: first });
    expect([listReviews(db, "tides").length, state()]).toEqual([1, "draft"]);
    expect((await ask("GET", "/")).text).not.toContain("Awaiting review");
    await send({ do: "send", version: currentVersion(db, "tides")!.version });
    expect(iasp.saveDraft).toHaveBeenLastCalledWith(expect.anything(), "p1", []);
  });

  it("says what the piece was for before, so that the post loses those tags", async () => {
    const moon = { kind: "catalogue", id: "moon" }, sea = { kind: "catalogue", id: "sea" };
    const sendNow = async () => {
      await send({ do: "send", version: currentVersion(db, "tides")!.version });
      return iasp.saveDraft.mock.calls.at(-1)!.slice(1);
    };
    expect(await sendNow()).toEqual([null, []]);
    const second = save({ base_version: first, for: moon });
    expect(await sendNow()).toEqual(["p1", [sea]]);
    const third = save({ base_version: second, for: null });
    expect(await sendNow()).toEqual(["p1", [moon, sea]]);
    save({ base_version: third, for: sea });
    expect(await sendNow()).toEqual(["p1", [moon]]);
    savePiece(db, "waves", { base_version: null, source: "w", for: moon }, agent, ["catalogue"]);
    expect(await sendNow()).toEqual(["p1", [moon]]); // another piece's target doesn't matter here
  });

  it("goes by the version that is sent when a newer one is saved while the named post is looked up", async () => {
    iasp.post.mockImplementationOnce(async () => {
      save({ base_version: first, for: { kind: "catalogue", id: "moon" } });
      return { answer: { status: "draft", for: [{ kind: "catalogue", id: "sea" }] } };
    });
    expect((await send({ do: "send", version: first, post: "p9" })).status).toBe(303);
    expect(iasp.saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ version: first }), "p9", []);
  });

  it("twice at once makes one post", async () => {
    iasp.saveDraft.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30));
      return { answer: DRAFT };
    });
    await Promise.all([send({ do: "send", version: first }), send({ do: "send", version: first })]);
    expect(iasp.saveDraft.mock.calls.map(([, post]) => post)).toEqual([null, "p1"]);
  });

  it("asks nothing of Ghost on a site without drafts", async () => {
    await start(false);
    expect((await send({ do: "send", version: first })).status).toBe(303);
    expect((await ask("GET", PAGE)).text).not.toContain("Ghost");
    expect((await send({ do: "approve", review: latest() })).status).toBe(303);
    expect(state()).toBe("approved");
    expect([iasp.saveDraft, iasp.post].map((f) => f.mock.calls.length)).toEqual([0, 0]);
  });
});

it("keeps reviews and decisions as they were", () => {
  const id = recordReview(db, "tides", first, DRAFT, ana);
  expect(decide(db, "tides", id, "approved", null, "Ana")).toBeNull();
  expect(decide(db, "tides", id, "changes", "No.", "Ana")).toBe("decided");
  expect(decide(db, "other", id, "approved", null, "Ana")).toBe("no such review");
  for (const sql of ["UPDATE reviews SET version = 'x'", "DELETE FROM reviews", "UPDATE decisions SET decision = 'changes'", "DELETE FROM decisions", `INSERT OR REPLACE INTO decisions VALUES (${id}, 'changes', 'x', 'x', NULL)`]) {
    expect(() => db.exec(sql), sql).toThrow(/never/);
  }
  expect(() => recordReview(db, "tides", "9-x", null, ana)).toThrow("FOREIGN KEY");
  expect(listReviews(db, "tides")).toEqual([expect.objectContaining({ id, ghost: DRAFT, decision: "approved", decided_by: "Ana" })]);
});

describe("iasp-mcp's Ghost tools", () => {
  const calls: { name: string; arguments: Record<string, unknown> }[] = [];
  const mcp = async (reply: (name: string, args: Record<string, unknown>) => { error?: string; json?: unknown; raw?: string }) => {
    calls.length = 0;
    const at = await listen(
      http.createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        const { params } = JSON.parse(body);
        calls.push(params);
        const { error, json, raw } = reply(params.name, params.arguments);
        res.setHeader("content-type", "application/json").end(raw ?? JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ...(error && { isError: true }), content: [{ type: "text", text: error ?? JSON.stringify(json) }] } }));
      }),
    );
    return iaspAt(`http://127.0.0.1:${at}`);
  };

  it("are asked for a new draft with everything that changes how it reads", async () => {
    const v2 = save({ base_version: first, source: "x\n", stage: "draft", csl: "apa", bibtex_content: "@book{a}", credit: { contributors: ["Ana"] } }, ana);
    const { details: _, ...answered } = DRAFT;
    const real = await mcp((name) => ({ json: name === "get_ghost_post" ? POST : { ...answered, action: "created", stylesheet: "linked" } }));
    expect(await real.saveDraft(currentVersion(db, "tides")!, null, [{ kind: "catalogue", id: "moon" }])).toEqual({ answer: DRAFT });
    expect(currentVersion(db, "tides")!.version).toBe(v2);
    expect(calls).toEqual([
      {
        name: "publish_to_ghost",
        arguments: { markdown: "x\n", for: { kind: "catalogue", id: "sea" }, not_for: [{ kind: "catalogue", id: "moon" }], stage: "draft", csl: "apa", bibtex_content: "@book{a}", credit: { provenance: { contributors: ["Ana"] }, placement: "titlepage" }, create_only: true },
      },
      { name: "get_ghost_post", arguments: { post_id: "p1" } },
    ]);
  });

  it("give what Ghost has after a save, unless it is of another text or can't be read", async () => {
    const v = currentVersion(db, "tides")!;
    const after = async (post: object) => (await (await mcp((name) => (name === "get_ghost_post" ? post : { json: DRAFT }))).saveDraft(v, null, [])) as { answer: GhostDraft };
    const excerpt = await after({ json: { ...POST, custom_excerpt: "Short." } });
    expect(excerpt.answer.details).toEqual({ ...DRAFT.details, excerpt: "Short." });
    for (const post of [{ error: "Ghost is down." }, { json: { outcome: "not in Ghost" } }, { json: { ...POST, body_sha256: "b".repeat(64) } }]) expect(await after(post)).toEqual({ answer: { ...DRAFT, details: null } });
  });

  it("make a new draft when the known post was deleted, but not after another failure", async () => {
    const v = currentVersion(db, "tides")!;
    const gone = await mcp((_, args) => (args.post_id ? { error: "Ghost has no post with id 'p1'; leave post_id out to create a new draft." } : { json: { ...DRAFT, id: "p2" } }));
    expect(await gone.saveDraft(v, "p1", [])).toMatchObject({ answer: { id: "p2" } });
    expect(calls.map((c) => [c.name, c.arguments.post_id, c.arguments.create_only])).toEqual([["publish_to_ghost", "p1", undefined], ["publish_to_ghost", undefined, true], ["get_ghost_post", "p2", undefined]]);
    const live = await mcp(() => ({ error: "The Ghost post 'tides' is published, and publish_to_ghost only writes drafts." }));
    expect(await live.saveDraft(v, "p1", [])).toEqual({ problem: "iasp-mcp answered: The Ghost post 'tides' is published, and publish_to_ghost only writes drafts." });
    expect(calls).toHaveLength(1);
  });

  it("aren't believed when an answer is odd", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const v = currentVersion(db, "tides")!;
    for (const json of [{}, null, { ...DRAFT, rendered_sha256: "x" }, { ...DRAFT, editor_url: "javascript:alert(1)" }, { ...DRAFT, preview_url: undefined }]) {
      expect(await (await mcp(() => ({ json }))).saveDraft(v, null, []), JSON.stringify(json)).toEqual({ problem: "iasp-mcp's answer can't be read." });
    }
    expect(await (await mcp(() => ({ raw: '{"jsonrpc":"2.0","id":1,"error":{"message":"Tool not found"}}' }))).post("p1")).toEqual({ problem: "iasp-mcp answered: Tool not found" });
    expect(await (await mcp(() => ({ json: { status: "published", body_sha256: SHA } }))).post("p1")).toEqual({ answer: { status: "published", body_sha256: SHA } });
  });
});

describe("sending by an agent", () => {
  const CLEAN = { answer: { html: "<p>Tides</p>", issues: [], warnings: [] } };
  const agentSend = async (version: string, body: object = {}, piece = "tides") => {
    const got = await ask("POST", `/api/agent/pieces/${piece}/review`, JSON.stringify({ version, sent_by: agent.name, ...body }), { authorization: `Bearer ${KEY}`, "content-type": "application/json" });
    return { status: got.status, body: JSON.parse(got.text) };
  };
  beforeEach(() => void iasp.preview.mockResolvedValue(CLEAN));

  it("records the application that an agent sent it through", async () => {
    await ask("POST", "/api/agent/pieces/tides/review", JSON.stringify({ version: first, sent_by: "codex" }), { authorization: `Bearer ${APP_KEY}`, "content-type": "application/json" });
    expect(listReviews(db, "tides")[0]).toMatchObject({ version: first, sent_by: "codex, through Concept Clusters", sender_kind: "agent" });
  });

  it("makes the draft and puts the piece before a person, as the agent's", async () => {
    const warning = { severity: "warning", code: "citation-unresolved", line: 1, message: "No record." };
    iasp.preview.mockResolvedValue({ answer: { ...CLEAN.answer, issues: [warning], warnings: ["Look <here>.", "Slow."] } });
    expect(await agentSend(first)).toEqual({ status: 201, body: { site: "essay", name: "tides", result: "sent", version: first, preview_url: DRAFT.preview_url, issues: [warning], warnings: ["Look <here>.", "Slow."] } });
    expect(iasp.preview).toHaveBeenCalledWith("# Tides\n", expect.objectContaining({ version: first }));
    expect(iasp.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ version: first }), null, []);
    expect(listReviews(db, "tides")).toMatchObject([{ version: first, sent_by: agent.name, sender_kind: "agent", decision: null }]);
    expect((await ask("GET", "/")).text).toContain(`by ${agent.name}`);
    expect((await ask("GET", PAGE)).text).toContain(`${agent.name} sent it`);
    expect((await send({ do: "approve", review: latest() })).status).toBe(303);
  });

  it("changes nothing for a version that waits or is approved", async () => {
    await send({ do: "send", version: first });
    const both = await Promise.all([agentSend(first), agentSend(first)]);
    for (const got of both) expect(got).toMatchObject({ status: 200, body: { result: "in-review" } });
    await send({ do: "approve", review: latest() });
    expect(await agentSend(first)).toMatchObject({ status: 200, body: { result: "approved" } });
    expect([listReviews(db, "tides").length, iasp.saveDraft.mock.calls.length, state()]).toEqual([1, 1, "approved"]);
  });

  it("sends once when asked twice at the same time", async () => {
    iasp.preview.mockImplementation(() => new Promise((done) => setTimeout(() => done(CLEAN), 100))); // so that they overlap
    const both = await Promise.all([agentSend(first), agentSend(first)]);
    expect(both.map((r) => r.body.result)).toEqual(["sent", "in-review"]);
    expect([listReviews(db, "tides").length, iasp.saveDraft.mock.calls.length]).toEqual([1, 1]);
  });

  it("needs a new version once a person asked for changes", async () => {
    await agentSend(first);
    await send({ do: "changes", review: latest(), note: "Cite it." });
    expect(await agentSend(first)).toMatchObject({ status: 409, body: { result: "changes-requested", changes_requested: { version: first, note: "Cite it.", by: "Ana" } } });
    const second = save({ base_version: first, source: "# Tides 2\n" });
    expect(await agentSend(first)).toMatchObject({ status: 409, body: { result: "stale", current_version: second } });
    expect((await agentSend(second)).body.result).toBe("sent");
    expect(iasp.saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ version: second }), "p1", []);
  });

  it("isn't done with an error in the text, or when it can't be checked", async () => {
    const misquote = { severity: "error", code: "quote-text-differs", line: 3, message: "The words differ." };
    iasp.preview.mockResolvedValueOnce({ answer: { ...CLEAN.answer, issues: [misquote] } });
    expect(await agentSend(first)).toMatchObject({ status: 422, body: { result: "errors", issues: [misquote] } });
    iasp.preview.mockResolvedValueOnce({ problem: "iasp-mcp can't be reached right now." });
    expect(await agentSend(first)).toMatchObject({ status: 409, body: { result: "not-sent", reason: "The piece can't be checked. iasp-mcp can't be reached right now." } });
    iasp.saveDraft.mockResolvedValueOnce({ problem: "iasp-mcp answered: Ghost already has a post." });
    expect(await agentSend(first)).toMatchObject({ status: 409, body: { result: "not-sent", reason: expect.stringContaining("Ghost already has a post") } });
    expect([listReviews(db, "tides"), state()]).toEqual([[], "draft"]);
    expect((await send({ do: "send", version: first })).status).toBe(303); // a person may
  });

  it("never replaces an edit that someone made in Ghost", async () => {
    await agentSend(first);
    const second = save({ base_version: first, source: "# Tides 2\n" });
    const edits: [object, string][] = [
      [{ body_sha256: "b".repeat(64) }, "(text)"],
      [{ body_sha256: null }, "(text)"],
      [{ title: "Tides, again" }, "(title)"],
      [{ custom_excerpt: "Short." }, "(excerpt)"],
      [{ tags: [...POST.tags, { name: "Moon" }] }, "(tags)"],
      [{ title: "T", tags: [] }, "(title, tags)"],
      [{ tags: undefined }, "can't be checked"],
    ];
    for (const [edit, said] of edits) {
      iasp.post.mockResolvedValueOnce({ answer: { ...POST, ...edit } });
      expect(await agentSend(second), said).toMatchObject({ status: 409, body: { result: "not-sent", reason: expect.stringContaining(said) } });
    }
    iasp.post.mockResolvedValueOnce({ problem: "iasp-mcp can't be reached right now." });
    expect((await agentSend(second)).body.reason).toContain("can't be checked");
    expect(iasp.saveDraft).toHaveBeenCalledTimes(1);
    iasp.post.mockResolvedValueOnce({ answer: { outcome: "not in Ghost" } });
    // What Ghost had after this one isn't known, so the next can't be compared.
    iasp.saveDraft.mockResolvedValueOnce({ answer: { ...DRAFT, details: null } });
    expect((await agentSend(second)).body.result).toBe("sent");
    const third = save({ base_version: second, source: "# Tides 3\n" });
    expect((await agentSend(third)).body.reason).toContain("can't be checked");
    expect((await send({ do: "send", version: third })).status).toBe(303);
  });

  it("waits until every agent is credited", async () => {
    db.prepare("INSERT INTO waiting_credits (piece, version, client) VALUES ('tides', ?, '{}')").run(first);
    expect(await agentSend(first)).toMatchObject({ status: 409, body: { result: "not-sent", reason: expect.stringContaining("credit doesn't name every agent") } });
    expect(iasp.preview).not.toHaveBeenCalled();
  });

  it("works without Ghost, and only for a request that fits", async () => {
    await start(false);
    expect((await agentSend(first)).body).toMatchObject({ result: "sent", preview_url: null });
    expect([iasp.saveDraft.mock.calls.length, iasp.post.mock.calls.length, state()]).toEqual([0, 0, "in review"]);
    expect((await agentSend("1-x", {}, "winds")).status).toBe(404);
    for (const body of [{ sent_by: " " }, { version: null }, { post: "p9" }]) expect((await agentSend(first, body)).status).toBe(400);
    expect((await ask("GET", "/api/agent/pieces/tides/review", "", { authorization: `Bearer ${KEY}` })).status).toBe(405);
    expect((await ask("POST", "/api/agent/pieces/tides/review", "{}", { "content-type": "application/json" })).status).toBe(401);
  });
});
