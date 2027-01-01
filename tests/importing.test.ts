import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { type GhostPost, type Iasp } from "../src/iasp.js";
import { importPieces, PIECES_FILE } from "../src/importing.js";
import { currentVersion, listPieces, listVersions, savePiece } from "../src/pieces.js";
import { listPublications, placesOf, recordPublication } from "../src/publications.js";
import { decide, listReviews, recordReview, stateOf } from "../src/reviews.js";
import { sendForAgent } from "../src/sending.js";

const SITE = { targets: ["catalogue"], ghostDrafts: true, authorName: "Ana" };
const BY = "Ana, copying from Elsewhere";
const SENT = "a".repeat(64);
const tides = { kind: "catalogue", id: "tides" };
const credit = { collaboration: "ai", contributors: [{ name: "Claude", kind: "generative" }] };
const piece = { name: "catalogue-tides", source: "# Tides\n", for: tides, stage: "draft", csl: "apa", bibtex_content: "@book{a}", credit, ghost: { post_id: "p1", rendered_sha256: SENT } };

let db: DB;
let posts: Record<string, GhostPost>;
let asked: number;
const iasp: Pick<Iasp, "post"> = {
  post: async (id) => {
    asked++;
    return posts[id] ? { answer: posts[id] } : { problem: "iasp-mcp can't be reached right now." };
  },
};
beforeEach(() => {
  db = openDb(":memory:");
  asked = 0;
  posts = { p1: { status: "published", title: "Tides", custom_excerpt: "On tides", tags: [{ name: "Sea" }, { name: "#cc-catalogue-tides" }], for: [tides], url: "https://e.example/tides/", updated_at: "t1", body_sha256: SENT } };
});

const copy = (pieces: object[] = [piece], apply = true, site = SITE) => importPieces(db, site, iasp, PIECES_FILE.parse({ from: "Elsewhere", pieces }), apply);
const state = (name = piece.name) => stateOf(currentVersion(db, name)!.version, listReviews(db, name));
const ghostPlace = () => placesOf(db, piece.name, ["Ghost"])[0];

describe("copying pieces in", () => {
  it("keeps everything of a published one, as approved and published", async () => {
    expect(await copy()).toEqual({ problems: [], pieces: [{ name: piece.name, outcome: "new", state: "approved", url: "https://e.example/tides/", notes: [] }] });
    const { ghost: _, name: __, ...content } = piece;
    expect(currentVersion(db, piece.name)).toMatchObject({ ...content, number: 1, saved_by: BY, saver_kind: "person" });
    expect(ghostPlace()).toMatchObject({ state: "current", url: "https://e.example/tides/", changed: [], unchecked: [], recorded_by: BY, main: true });
    expect(listReviews(db, piece.name)).toMatchObject([
      { decision: "approved", decided_by: BY, note: "It was published in Ghost before it was copied here.", ghost: { id: "p1", rendered_sha256: SENT, editor_url: "https://e.example/ghost/#/editor/post/p1", details: { title: "Tides", excerpt: "On tides", tags: ["Sea", "#cc-catalogue-tides"] } } },
    ]);
  });

  it("leaves a draft to be decided about", async () => {
    Object.assign(posts.p1, { status: "draft", url: "https://e.example/p/1/" });
    expect((await copy()).pieces).toMatchObject([{ outcome: "new", state: "in review", url: null }]);
    expect([listReviews(db, piece.name)[0].decision, listPublications(db, piece.name)]).toEqual([null, []]);
  });

  it("says when someone changed the text in Ghost", async () => {
    posts.p1.body_sha256 = null;
    expect((await copy()).pieces[0].notes).toEqual([expect.stringContaining("Someone changed its text in Ghost")]);
    expect(ghostPlace()).toMatchObject({ state: "current", changed: ["text"] });
  });

  it("copies one whose post is gone, or that never had one, as a draft", async () => {
    posts.p1 = { outcome: "not in Ghost" };
    const { pieces } = await copy([piece, { name: "waves", source: "# Waves\n" }]);
    expect(pieces).toMatchObject([{ state: "draft", notes: [expect.stringContaining("isn't in Ghost any more")] }, { state: "draft", notes: [] }]);
    expect(listReviews(db, piece.name)).toEqual([]);
  });

  it("only says what it would do, unless told to do it", async () => {
    const would = await copy([piece], false);
    expect(listPieces(db).total).toBe(0);
    expect(await copy()).toEqual(would);
  });

  it("lets an agent's next version go to the same post", async () => {
    Object.assign(posts.p1, { status: "draft", url: "https://e.example/p/1/" });
    await copy();
    const saved = savePiece(db, piece.name, { base_version: currentVersion(db, piece.name)!.version, source: "# Tides, again\n" }, { name: "agent", kind: "agent" }, SITE.targets);
    let sentTo: string | null | undefined;
    const draft = { ...listReviews(db, piece.name)[0].ghost! };
    const full = {
      ...iasp,
      preview: async () => ({ answer: { html: "", issues: [], warnings: [] } }),
      saveDraft: async (_: unknown, post: string | null) => ((sentTo = post), { answer: draft }),
    } as unknown as Iasp;
    expect(await sendForAgent(db, full, true, piece.name, (saved as { version: string }).version, "agent")).toMatchObject({ result: "sent" });
    expect(sentTo).toBe("p1");
  });
});

describe("copying again", () => {
  const records = () => [listVersions(db, piece.name).length, listReviews(db, piece.name).length, listPublications(db, piece.name).length];

  it("adds nothing when nothing changed", async () => {
    await copy();
    expect((await copy()).pieces).toMatchObject([{ outcome: "same", state: "approved", url: "https://e.example/tides/" }]);
    expect(records()).toEqual([1, 1, 1]);
  });

  it("brings a copy up to date", async () => {
    await copy();
    const sent = "b".repeat(64);
    Object.assign(posts.p1, { status: "draft", url: "https://e.example/p/1/", body_sha256: sent });
    const { pieces } = await copy([{ ...piece, source: "# Tides, revised\n", ghost: { post_id: "p1", rendered_sha256: sent } }]);
    expect(pieces).toMatchObject([{ outcome: "updated", state: "in review", url: null }]);
    expect(records()).toEqual([2, 2, 2]);
    expect(ghostPlace().state).toBe("not published");
  });

  it.each<[string, object, object]>([
    ["rendered again from the same source", {}, { body_sha256: "b".repeat(64) }],
    ["changed without a change to what readers see", { source: "# Tides\n\n<!-- checked -->\n" }, {}],
  ])("records one that was %s", async (_, more, post) => {
    await copy();
    Object.assign(posts.p1, post);
    const { pieces } = await copy([{ ...piece, ...more, ghost: { post_id: "p1", rendered_sha256: posts.p1.body_sha256 } }]);
    expect(pieces).toMatchObject([{ outcome: "updated", state: "approved", notes: [] }]);
    expect([listReviews(db, piece.name).length, ghostPlace().state]).toEqual([2, "current"]);
  });

  it("records that it was published meanwhile", async () => {
    const { status, url } = posts.p1;
    Object.assign(posts.p1, { status: "draft", url: "https://e.example/p/1/" });
    await copy();
    Object.assign(posts.p1, { status, url });
    expect((await copy()).pieces).toMatchObject([{ outcome: "updated", state: "approved", url }]);
    expect(ghostPlace().state).toBe("current");
  });

  it.each<[string, () => unknown]>([
    ["sent again", () => recordReview(db, piece.name, currentVersion(db, piece.name)!.version, listReviews(db, piece.name)[0].ghost, { name: "Ana", kind: "person" })],
    ["published", () => recordPublication(db, piece.name, "Substack", { version: currentVersion(db, piece.name)!.version, url: "https://s.example/tides" }, "Ana")],
    ["saved", () => savePiece(db, piece.name, { base_version: currentVersion(db, piece.name)!.version, source: "# Mine\n" }, { name: "Ana", kind: "person" }, SITE.targets)],
    ["decided about", () => decide(db, piece.name, listReviews(db, piece.name)[0].id, "changes", "Shorter", "Ana")],
  ])("leaves alone one that someone %s here", async (_, act) => {
    Object.assign(posts.p1, { status: "draft", url: "https://e.example/p/1/" });
    await copy();
    act();
    const before = [records(), currentVersion(db, piece.name), state()];
    expect((await copy([{ ...piece, source: "# Newer there\n" }])).pieces).toMatchObject([{ outcome: "changed here" }]);
    expect([records(), currentVersion(db, piece.name), state()]).toEqual(before);
  });
});

describe("a problem with any piece", () => {
  const waves = { name: "waves", source: "# Waves\n" };
  it.each<[string, object[], () => void, string]>([
    ["a post that can't be read", [waves, { ...piece, ghost: { ...piece.ghost, post_id: "p2" } }], () => {}, "can't be reached"],
    ["a post of something else", [waves, piece], () => void (posts.p1.for = [{ kind: "catalogue", id: "other" }]), "isn't tagged for the catalogue 'tides'"],
    ["an answer that says too little", [waves, piece], () => void delete posts.p1.body_sha256, "doesn't say what Ghost has"],
    ["a status that Ghost doesn't have", [waves, piece], () => void (posts.p1.status = "hidden"), "doesn't say what Ghost has"],
    ["the same target twice", [piece, { ...waves, for: tides }], () => {}, "'catalogue-tides' is already the piece for the catalogue 'tides'"],
    ["the same name twice", [waves, waves], () => {}, "twice"],
    ["a name that can't be one", [waves, { ...waves, name: "No Name" }], () => {}, "can't name a piece"],
    ["an unknown kind of target", [{ ...waves, for: { kind: "recipe", id: "soup" } }], () => {}, "not for a 'recipe'"],
  ])("copies nothing: %s", async (_, pieces, prepare, problem) => {
    prepare();
    expect((await copy(pieces)).problems).toEqual([expect.stringContaining(problem)]);
    expect(listPieces(db).total).toBe(0);
  });

  it("is found before Ghost is asked, when the site has no Ghost", async () => {
    expect((await copy([piece], true, { ...SITE, ghostDrafts: false })).problems).toEqual([expect.stringContaining("doesn't use Ghost")]);
    expect([listPieces(db).total, asked]).toEqual([0, 0]);
  });
});

describe("the command", () => {
  const run = (database: string, input: string, ...args: string[]) =>
    spawnSync(process.execPath, ["--import", "tsx", "src/import.ts", ...args], {
      input,
      encoding: "utf8",
      env: { PATH: process.env.PATH, PUBLISHER_SITE: "essay", PUBLISHER_DB: database, PUBLISHER_ADMIN_KEY: "k".repeat(32), PUBLISHER_AUTHOR_NAME: "Ana" },
    });

  it("changes nothing without --apply, and refuses a file that it can't use", () => {
    const folder = mkdtempSync(join(tmpdir(), "publisher-import-"));
    try {
      const database = join(folder, "essay.db");
      const file = JSON.stringify({ from: "Elsewhere", pieces: [{ name: "waves", source: "# Waves\n" }] });
      const total = () => {
        const there = openDb(database);
        const found = listPieces(there).total;
        there.close();
        return found;
      };
      expect(run(database, file)).toMatchObject({ status: 0, stdout: expect.stringContaining("waves: new; draft\n\nNothing was copied yet.") });
      expect(total()).toBe(0);
      expect(run(database, file, "--apply")).toMatchObject({ status: 0, stdout: expect.stringContaining("Copied to essay.") });
      expect(total()).toBe(1);
      expect(run(database, "{", "--apply")).toMatchObject({ status: 1, stderr: "The file isn't JSON.\n" });
      expect(run(database, '{"from":"Elsewhere","pieces":[{"name":"waves"}]}', "--apply")).toMatchObject({ status: 1, stderr: expect.stringContaining("pieces.0.source") });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 20_000);
});
