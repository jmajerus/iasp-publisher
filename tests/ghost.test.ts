import { createHash } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { type GhostPost, type Iasp, iaspAt } from "../src/iasp.js";
import { changedInPost } from "../src/ghost.js";
import { currentVersion, formerTargets, type FullVersion, getVersion, type SaveRequest, savePiece, type Target } from "../src/pieces.js";
import { listPublications, placesOf } from "../src/publications.js";
import { approvedVersion, listReviews } from "../src/reviews.js";
import { createServer } from "../src/server.js";
import { signedInAs } from "./signed-in.js";

const AGENT_KEY = "k".repeat(64);
const ana = { name: "Ana", kind: "person" } as const;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const LINK = "https://e.example/tides/";

const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));
const listen = async (server: http.Server) => {
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

let db: DB;
let base: string;
let person: string | null;
/** Ghost's post. `text` is its body. */
let post: { status: string; text: string; title: string; custom_excerpt: string | null; tags: string[]; updated_at: string } | null;
/** What the renderer adds to every source. */
let look: string;
let down: boolean;
/** The write gets through, and its answer doesn't. */
let loseAnswer: boolean;
let writes: string[];
let clock: number;

const DOWN = { problem: "iasp-mcp can't be reached right now." };
const change = (more: Partial<NonNullable<typeof post>>) => void (post = { ...(post ?? { status: "draft", text: "", title: "", custom_excerpt: null, tags: [], updated_at: "" }), ...more, updated_at: `t${++clock}` });
const shown = (): GhostPost => (post ? { ...post, tags: post.tags.map((name) => ({ name })), for: post.tags.flatMap((name) => { const [, kind, id] = /^#cc-([a-z]+)-(.+)$/.exec(name) ?? []; return kind ? [{ kind, id }] : []; }), url: LINK, body_sha256: sha(post.text) } : { outcome: "not in Ghost" });
const rendered = (v: FullVersion, notFor: Target[]) => {
  const tag = (t: Target) => `#cc-${t.kind}-${t.id}`;
  const kept = (post?.tags ?? []).filter((t) => !notFor.some((n) => tag(n) === t) && !(v.for && tag(v.for) === t));
  return { text: v.source + look, title: /^# (.*)/.exec(v.source)![1], custom_excerpt: post?.custom_excerpt ?? null, tags: [...kept, ...(v.for ? [tag(v.for)] : [])] };
};
const asDraft = (r: ReturnType<typeof rendered>) => ({ id: "p1", title: r.title, preview_url: "https://e.example/p/1/", editor_url: "https://e.example/ghost/1", url_when_published: LINK, rendered_sha256: sha(r.text), details: { title: r.title, excerpt: r.custom_excerpt, tags: r.tags }, iasp: null, warnings: [] as string[] });
const ghost: Iasp = {
  preview: async () => ({ answer: { html: "", issues: [], warnings: [] } }),
  compare: async () => DOWN,
  element: async () => DOWN,
  post: async () => (down ? DOWN : { answer: shown() }),
  saveDraft: async (v, _, notFor) => {
    if (post?.status === "published") return { problem: "iasp-mcp answered: the post is published." };
    const r = rendered(v, notFor);
    change({ ...r, status: "draft" });
    return { answer: asDraft(r) };
  },
  live: {
    prepare: async (v, _, notFor, live) => {
      const was = live && live.rendered_sha256 === sha(post!.text) ? rendered(live.version, []).text : null;
      return { answer: { draft: { ...asDraft(rendered(v, notFor)), preview_url: LINK, replaces: { updated_at: post!.updated_at } }, now: shown(), elsewhere: was !== null && was !== post!.text ? { before: post!.text, after: was } : null } };
    },
    publish: async (sent, updatedAt, replacing) => {
      if (down) return DOWN;
      const r = replacing && rendered(replacing.version, replacing.notFor);
      if (post!.updated_at !== updatedAt || sha(r ? r.text : post!.text) !== sent.rendered_sha256) return { problem: "iasp-mcp answered: that isn't what was approved." };
      change({ ...r, status: "published" });
      writes.push(r ? "text" : "status");
      return loseAnswer ? DOWN : { answer: shown() };
    },
  },
};

const start = async (iasp: Iasp = ghost) =>
  void (base = await listen(createServer(db, { site: "essay", agentKey: AGENT_KEY, appKeys: [], targets: ["catalogue"], iaspMcp: null, provenanceMcp: null, ghostDrafts: true, ghostPublishKey: null, byHand: ["Substack"] }, signedInAs(() => person), iasp)));
const read = (text: string) => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
const get = async (page: string) => read(await (await fetch(`${base}/pieces/tides/${page}`)).text());
const act = async (page: string, fields: Record<string, string>, headers: Record<string, string> = { origin: base }) => {
  const res = await fetch(`${base}/pieces/tides/${page}`, { method: "POST", redirect: "manual", headers, body: new URLSearchParams(fields) });
  return { status: res.status, to: res.headers.get("location"), text: read(await res.text()) };
};
const save = (source: string, more: Partial<SaveRequest> = {}) => {
  const result = savePiece(db, "tides", { source, base_version: currentVersion(db, "tides")?.version ?? null, ...more }, ana, ["catalogue"]);
  if (result.result !== "saved") throw new Error(result.result);
  return result.version;
};
const send = (version: string, more = {}) => act("review", { do: "send", version, ...more });
const decide = (what: string) => act("review", { do: what, review: String(listReviews(db, "tides")[0].id) });
const publish = (version = approvedVersion(listReviews(db, "tides"))!) => act("publishing", { do: "to-ghost", version });
const agentSend = async (version: string) => (await (await fetch(`${base}/api/agent/pieces/tides/review`, { method: "POST", headers: { authorization: `Bearer ${AGENT_KEY}`, "content-type": "application/json" }, body: JSON.stringify({ version, sent_by: "agent" }) })).json()) as any;
const place = () => placesOf(db, "tides", ["Ghost"])[0];

let first: string;
beforeEach(async () => {
  [db, person, post, look, down, loseAnswer, writes, clock] = [openDb(":memory:"), "Ana", null, "", false, false, [], 0];
  first = save("# Tides\n");
  await start();
});
/** The first version, approved and public. */
const published = async () => {
  await send(first);
  expect((await decide("approve-publish")).status).toBe(303);
  writes = [];
};

describe("publishing a reviewed draft", () => {
  it("is one step with approving it, and changes nothing but its status", async () => {
    await send(first);
    expect(await get("review")).toContain("Approve and publish version 1");
    expect(post!.status).toBe("draft");
    expect(await decide("approve-publish")).toMatchObject({ status: 303, to: "/pieces/tides/publishing" });
    expect([post!.status, writes]).toEqual(["published", ["status"]]);
    expect(place()).toMatchObject({ state: "current", version: first, url: LINK, changed: [], unchecked: [], recorded_by: "Ana", main: true });
    expect(await get("publishing")).not.toContain('value="to-ghost"');
  });

  it("can wait after approving", async () => {
    await send(first);
    expect((await publish("x")).status).toBe(409);
    await decide("approve");
    expect([post!.status, place().state]).toEqual(["draft", "not published"]);
    expect(await get("publishing")).toContain("Publish version 1");
    expect((await publish()).status).toBe(303);
    expect([post!.status, place().state]).toEqual(["published", "current"]);
  });

  it("keeps a tag and a title that someone set in Ghost, and says so", async () => {
    await send(first);
    change({ tags: ["Sea"], title: "Tides!" });
    await decide("approve-publish");
    expect(post).toMatchObject({ status: "published", tags: ["Sea"], title: "Tides!" });
    expect(place()).toMatchObject({ state: "current", changed: ["title", "tags"] });
  });

  it("is refused for another text, and leaves the approval", async () => {
    await send(first);
    await decide("approve");
    change({ text: "Edited." });
    const got = await publish();
    expect([got.status, got.text.includes("It isn't published. The post in Ghost isn't as it was")]).toEqual([409, true]);
    for (const [status, said] of [["scheduled", "at the time that was set"], ["sent", "by email only"], ["odd", "doesn't say"]]) {
      post!.status = status;
      expect((await publish()).text).toContain(said);
    }
    post = null;
    expect((await publish()).text).toContain("isn't in Ghost any more");
    down = true;
    expect((await publish()).text).toContain("can't be reached");
    expect([writes, listPublications(db, "tides"), approvedVersion(listReviews(db, "tides"))]).toEqual([[], [], first]);
  });

  it("says that it is approved when only publishing failed, and can be asked again", async () => {
    await send(first);
    loseAnswer = true;
    const got = await decide("approve-publish");
    expect([got.status, got.text.includes("It is approved, but it isn't published. iasp-mcp can't be reached")]).toEqual([409, true]);
    expect([approvedVersion(listReviews(db, "tides")), place().state, post!.status]).toEqual([first, "not published", "published"]);
    // It did get through: the next try finds that, and writes nothing.
    expect((await publish()).status).toBe(303);
    expect([place().state, writes]).toEqual(["current", ["status"]]);
  });

  it("isn't for a version approved before the page was opened, nor for one without a post", async () => {
    await send(first);
    await decide("approve");
    const second = save("# Tides 2\n");
    await send(second);
    await decide("approve");
    expect((await publish(first)).text).toContain("Another version is approved now");
    const plain = save("# Tides 3\n");
    db.prepare("INSERT INTO reviews (piece, version, sent_by, sender_kind, sent_at, ghost) VALUES ('tides', ?, 'Ana', 'person', 'x', NULL)").run(plain);
    await decide("approve");
    expect((await publish()).text).toContain("approved without a post in Ghost");
    expect(writes).toEqual([]);
  });
});

describe("a new version of a public post", () => {
  it("is reviewed while the post stays as it is, and then replaces it", async () => {
    await published();
    const second = save("# Tides 2\n", { for: { kind: "catalogue", id: "sea" } });
    const before = { ...post! };
    expect((await send(second)).status).toBe(303);
    expect([post, place().state]).toEqual([before, "current"]);
    const page = await get("review");
    for (const text of ["This version isn't in Ghost yet", `<td>Tides 2</td>`, "#cc-catalogue-sea", `/pieces/tides?version=${second}`, `/pieces/tides/changes?version=${second}&from=${first}`]) expect(page).toContain(text);
    expect(page).not.toContain("See the draft on the site");
    expect((await decide("approve")).status).toBe(303);
    expect([post, place().state]).toEqual([before, "behind"]);
    expect(await get("publishing")).toContain("Update the post to version 2");
    expect((await publish()).status).toBe(303);
    expect(post).toMatchObject({ status: "published", text: "# Tides 2\n", title: "Tides 2", tags: ["#cc-catalogue-sea"] });
    expect(place()).toMatchObject({ state: "current", version: second, changed: [] });
    expect(writes).toEqual(["text"]);

    // And once more, for something else. The tag of the former target goes.
    const third = save("# Tides 3\n", { for: { kind: "catalogue", id: "moon" } });
    await send(third);
    expect((await decide("approve-publish")).status).toBe(303);
    expect([post!.tags, place().version]).toEqual([["#cc-catalogue-moon"], third]);
  });

  it("is written with its own target when a newer version has another", async () => {
    await published();
    const second = save("# Tides 2\n", { for: { kind: "catalogue", id: "sea" } });
    await send(second);
    await decide("approve");
    save("# Tides 3\n", { for: { kind: "catalogue", id: "moon" } });
    expect([second, currentVersion(db, "tides")!.version].map((v) => formerTargets(db, "tides", getVersion(db, "tides", v)!))).toEqual([[], [{ kind: "catalogue", id: "sea" }]]);
    expect((await publish(second)).status).toBe(303);
    expect([post!.tags, place().state]).toEqual([["#cc-catalogue-sea"], "current"]);
  });

  it("isn't approved or published once the post is changed in Ghost", async () => {
    await published();
    const second = save("# Tides 2\n");
    await send(second);
    change({ tags: ["Sea"] });
    for (const what of ["approve", "approve-publish"]) expect((await decide(what)).text).toContain("It isn't approved. The post was changed in Ghost after this version was sent.");
    await send(second);
    await decide("approve");
    change({ text: "Edited." });
    expect((await publish()).text).toContain("isn't as it was when this version was sent");
    // Sent again, the person is told what it replaces. Then it goes.
    await send(second);
    expect(await get("review")).toContain("Someone changed this in Ghost after it was sent: text. Publishing this version replaces it.");
    expect((await decide("approve-publish")).status).toBe(303);
    expect([post!.text, post!.tags]).toEqual(["# Tides 2\n", ["Sea"]]);
  });

  it("isn't published over an edit though its own text is the same", async () => {
    await published();
    await send(save("# Tides\n", { for: { kind: "catalogue", id: "sea" } }));
    await decide("approve");
    change({ custom_excerpt: "By hand." });
    expect((await publish()).text).toContain("isn't as it was when this version was sent");
    expect([writes, place().version]).toEqual([[], first]);
  });

  it("is the same in Ghost's own capitals", () => {
    const sent = { ...asDraft(rendered(currentVersion(db, "tides")!, [])), details: { title: "Tides", excerpt: null, tags: ["moon phase"] } };
    const now = { title: "Tides", body_sha256: sent.rendered_sha256 };
    expect(changedInPost({ ...now, tags: [{ name: "Moon Phase" }] }, sent).changed).toEqual([]);
    expect(changedInPost({ ...now, title: "TIDES", tags: [{ name: "Moon" }] }, sent).changed).toEqual(["title", "tags"]);
  });

  it("says where else the words change", async () => {
    await published();
    look = "\nNow with a colophon.";
    await send(save("# Tides 2\n"));
    expect(await get("review")).toContain("words also change where the source didn't");
    // The renderer changes again before it is published.
    await decide("approve");
    look = "";
    expect((await publish()).text).toContain("that isn't what was approved");
    expect(post!.text).toBe("# Tides\n");
  });

  it("is published though the post was unpublished in between, once it is sent again", async () => {
    await published();
    const second = save("# Tides 2\n");
    await send(second);
    await decide("approve");
    change({ status: "draft" });
    expect((await publish()).status).toBe(409);
    await send(second);
    expect([post!.text, place().state]).toEqual(["# Tides 2\n", "not published"]);
    expect((await decide("approve-publish")).status).toBe(303);
    expect([post!.status, place().version]).toEqual(["published", second]);
  });

  it("isn't taken for what Ghost has before it is published", async () => {
    await published();
    // Only its title differs, so the text says nothing.
    look = "";
    const second = save("# Tides\n", { stage: "draft" });
    await send(second);
    change({ title: "Tides!" });
    await act("publishing", { do: "ghost" });
    expect(place()).toMatchObject({ version: first, changed: ["title"] });
  });

  it("is found when the answer to publishing it was lost", async () => {
    await published();
    const second = save("# Tides 2\n");
    await send(second);
    loseAnswer = true;
    expect((await decide("approve-publish")).status).toBe(409);
    expect(place().state).toBe("behind");
    loseAnswer = false;
    expect((await publish()).status).toBe(303);
    expect([place().version, writes]).toEqual([second, ["text"]]);
  });

  it("is found as well by reading what Ghost has, or by an agent's next send", async () => {
    await published();
    const second = save("# Tides 2\n");
    await send(second);
    loseAnswer = true;
    await decide("approve-publish");
    expect((await agentSend(save("# Tides 3\n"))).result).toBe("sent");
    expect((await act("publishing", { do: "ghost" })).status).toBe(303);
    expect(place()).toMatchObject({ state: "current", version: second, changed: [] });
  });

  it("can be the first one sent to a post that was there before", async () => {
    change({ status: "published", text: "By hand.", title: "Old", tags: ["#cc-catalogue-sea"] });
    const second = save("# Tides 2\n", { for: { kind: "catalogue", id: "sea" } });
    expect((await send(second, { post: "p1" })).status).toBe(303);
    expect(await get("review")).toContain("This wasn't sent from here: text. Publishing this version replaces it.");
    expect((await act("publishing", { do: "ghost" })).text).toContain("still has the text that it had before");
    expect((await decide("approve-publish")).status).toBe(303);
    expect([post!.text, place().version]).toEqual(["# Tides 2\n", second]);
  });
});

describe("who can publish to Ghost", () => {
  it("is a signed-in person, never an agent", async () => {
    await published();
    const second = save("# Tides 2\n");
    const ask = async (path: string, body: object) => {
      const res = await fetch(`${base}/api/agent/pieces/tides/${path}`, { method: "POST", headers: { authorization: `Bearer ${AGENT_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    // An agent can send it, and the public post stays as it is.
    expect(await ask("review", { version: second, sent_by: "agent" })).toMatchObject({ status: 201, body: { result: "sent", preview_url: null } });
    for (const path of ["publish", "publishing", "to-ghost"]) expect((await ask(path, { version: second })).status).toBe(404);
    for (const headers of [{}, { origin: "https://elsewhere.example" }] as Record<string, string>[]) expect((await act("review", { do: "approve-publish", review: "2" }, headers)).status).toBe(403);
    person = null;
    expect([(await decide("approve-publish")).status, (await publish(second)).status]).toEqual([401, 401]);
    expect([post!.text, writes]).toEqual(["# Tides\n", []]);
  });

  it("can't have an agent replace what someone changed in Ghost", async () => {
    await published();
    change({ text: "Edited." });
    const second = save("# Tides 2\n");
    expect((await agentSend(second)).reason).toContain("Someone may have edited the draft in Ghost since it was sent (text)");
    change({ text: "# Tides\n" });
    expect((await agentSend(second)).result).toBe("sent");
    // That one isn't in the post, so the next is compared with what is.
    expect((await agentSend(save("# Tides 3\n"))).result).toBe("sent");
  });

  it("is nobody on a site without the key", async () => {
    const { live: _, ...without } = ghost;
    await start(without);
    await send(first);
    const page = await get("review");
    expect([page.includes("Approve version 1"), page.includes("and publish")]).toEqual([true, false]);
    expect((await decide("approve-publish")).text).toContain("isn't set up to publish to Ghost");
    expect(await get("publishing")).not.toContain('value="to-ghost"');
    expect((await publish()).status).toBe(409);
    expect(post!.status).toBe("draft");
  });
});

describe("iasp-mcp's publishing endpoints", () => {
  const KEY = "g".repeat(64);
  let asked: { path: string; auth?: string; body: any }[];
  const at = async (json: unknown, status = 200) => {
    asked = [];
    const url = await listen(
      http.createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        asked.push({ path: req.url!, auth: req.headers.authorization, body: JSON.parse(body) });
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));
      }),
    );
    return iaspAt(url, undefined, KEY).live!;
  };
  const SHA = sha("x");
  const now = { status: "published", url: LINK, updated_at: "t1", title: "Tides" };
  const PLAN = { id: "p1", title: "Tides 2", editor_url: "https://e.example/ghost/1", rendered_sha256: SHA, details: { title: "Tides 2", excerpt: null, tags: [] }, replaces: now, changes_elsewhere: null, warnings: ["Look."], iasp: { renderer: "abc" } };

  it("are sent the version with all that changes how it reads, and the key", async () => {
    save("# Tides 2\n", { for: { kind: "catalogue", id: "sea" }, csl: "apa", credit: { contributors: ["Ana"] } });
    const v = currentVersion(db, "tides")!;
    const version = { markdown: "# Tides 2\n", for: { kind: "catalogue", id: "sea" }, csl: "apa", credit: { provenance: { contributors: ["Ana"] }, placement: "titlepage" } };
    const moon = { kind: "catalogue", id: "moon" };
    const { replaces: _, changes_elsewhere: __, ...rest } = PLAN;
    const draft = { ...rest, preview_url: LINK, url_when_published: LINK, replaces: { updated_at: "t1" } };
    const live = await at(PLAN);
    expect(await live.prepare(v, "p1", [moon], { version: v, rendered_sha256: SHA })).toEqual({ answer: { draft, now, elsewhere: null } });
    expect(asked).toEqual([{ path: "/api/ghost/prepare", auth: `Bearer ${KEY}`, body: { post_id: "p1", version: { ...version, not_for: [moon] }, live: { version, rendered_sha256: SHA } } }]);

    const done = { ...now, body_sha256: SHA };
    const again = await at(done);
    expect(await again.publish(draft, "t1", { version: v, notFor: [] })).toEqual({ answer: done });
    await again.publish(draft, "t1", null);
    const known = { post_id: "p1", updated_at: "t1", rendered_sha256: SHA };
    expect(asked.map((a) => [a.path, a.auth, a.body])).toEqual([["/api/ghost/publish", `Bearer ${KEY}`, { ...known, version }], ["/api/ghost/publish", `Bearer ${KEY}`, known]]);
  });

  it("aren't believed when an answer is odd, and say why they refuse", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const v = currentVersion(db, "tides")!;
    const draft = asDraft(rendered(v, []));
    const unreadable = { problem: "iasp-mcp's answer can't be read." };
    for (const odd of [{}, { ...PLAN, rendered_sha256: "x" }, { ...PLAN, replaces: { ...now, updated_at: undefined } }, { ...PLAN, replaces: { ...now, url: "javascript:x" } }]) expect(await (await at(odd)).prepare(v, "p1", [], null), JSON.stringify(odd)).toEqual(unreadable);
    const done = { ...now, body_sha256: draft.rendered_sha256 };
    for (const odd of [{}, { ...done, status: "draft" }, { ...done, url: "x" }, { ...done, body_sha256: SHA }]) expect(await (await at(odd)).publish(draft, "t1", null), JSON.stringify(odd)).toEqual(unreadable);
    expect(await (await at({ error: "The post was changed." }, 409)).publish(draft, "t1", null)).toEqual({ problem: "iasp-mcp answered: The post was changed." });
    expect(iaspAt("http://127.0.0.1:1").live).toBeUndefined();
  });
});
