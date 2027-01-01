import { once } from "node:events";
import http from "node:http";
import { connect, type AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { currentVersion, listVersions, MAX_SOURCE, savePiece } from "../src/pieces.js";
import { createServer } from "../src/server.js";
import { readSettings } from "../src/settings.js";
import { signedInAs } from "./signed-in.js";
import { titleOf } from "../src/title.js";

const KEY = "k".repeat(64);
const servers: http.Server[] = [];
let db: DB;
let port: number;

async function start(agentKey: string | null, targets = ["catalogue", "puzzle"], appKeys: { name: string; key: string }[] = []) {
  const server = createServer(db, { site: "essay", agentKey, appKeys, targets, iaspMcp: null, provenanceMcp: null, ghostDrafts: false, byHand: [], ghostPublishKey: null }, signedInAs(() => null)).listen(0, "127.0.0.1");
  servers.push(server);
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
}
async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, to = port) {
  const res = await fetch(`http://127.0.0.1:${to}/api/agent/${path}`, {
    method,
    headers: { authorization: `Bearer ${KEY}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as any };
}
const save = (name: string, body: object) => call("POST", `pieces/${name}`, { saved_by: "claude.ai", ...body });

beforeEach(async () => {
  db = openDb(":memory:");
  port = await start(KEY);
});
afterAll(() => servers.forEach((s) => s.close()));

describe("who may call", () => {
  it("needs this site's key, and says the same whatever is wrong", async () => {
    const answers = [
      await call("GET", "pieces", undefined, { authorization: "" }),
      await call("GET", "pieces", undefined, { authorization: `Bearer ${"x".repeat(64)}` }),
      await call("GET", "pieces", undefined, { authorization: KEY }),
      await call("GET", "nothing-here", undefined, { authorization: "" }),
      await call("GET", "pieces", undefined, {}, await start(null)),
      await call("GET", "pieces", undefined, { authorization: "Bearer null" }, await start(null)),
    ];
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(answers[0].status).toBe(401);
  });

  it("doesn't save without the key", async () => {
    await call("POST", "pieces/tides", { saved_by: "x", base_version: null, source: "x" }, { authorization: "" });
    expect(currentVersion(db, "tides")).toBeNull();
  });

  it("opens nothing but itself with the key", async () => {
    for (const path of ["/", "/api/agent", "/api", "/api/agent/../../"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { authorization: `Bearer ${KEY}` } });
      expect(res.status, path).toBe(401);
    }
  });

  it("lets an application in with its own key, and records that it came through it", async () => {
    const to = await start(KEY, ["catalogue"], [{ name: "Other", key: "o".repeat(64) }, { name: "Concept Clusters", key: "c".repeat(64) }]);
    const as = (key: string) => ({ authorization: `Bearer ${key.repeat(64)}` });
    const first = await call("POST", "pieces/tides", { saved_by: "claude-code", base_version: null, source: "# Tides\n" }, as("c"), to);
    expect([first.status, currentVersion(db, "tides")]).toMatchObject([201, { saved_by: "claude-code, through Concept Clusters", saver_kind: "agent" }]);
    await call("POST", "pieces/tides", { saved_by: "claude-code", base_version: first.body.version, source: "# Tides 2\n" }, {}, to);
    const { version, saved_by } = currentVersion(db, "tides")!;
    expect(saved_by).toBe("claude-code");
    await call("POST", "pieces/tides/review", { version, sent_by: "codex" }, as("c"), to);
    // Without iasp-mcp there is no check, so nothing was sent. What matters is that the key was let in.
    expect((await call("GET", "pieces/tides", undefined, as("o"), to)).status).toBe(200);
    expect((await call("GET", "pieces", undefined, as("x"), to)).status).toBe(401);
    // Its key is enough where iasp-mcp has none.
    expect((await call("GET", "pieces", undefined, as("c"), await start(null, [], [{ name: "Concept Clusters", key: "c".repeat(64) }]))).status).toBe(200);
  });

  it("takes only a long key from the settings", () => {
    const env = { PUBLISHER_SITE: "essay", PUBLISHER_DB: ":memory:", PUBLISHER_ADMIN_KEY: "a".repeat(32), PUBLISHER_AUTHOR_NAME: "Ana" };
    expect(readSettings(env).agentKey).toBeNull();
    expect(readSettings({ ...env, PUBLISHER_AGENT_KEY: KEY }).agentKey).toBe(KEY);
    let message = "";
    try {
      readSettings({ ...env, PUBLISHER_AGENT_KEY: "short-secret" });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("PUBLISHER_AGENT_KEY");
    expect(message).not.toContain("short-secret");
  });
});

describe("saving", () => {
  it("records every save as an agent's, whatever the request says", async () => {
    expect(await save("tides", { base_version: null, source: "# Tides\n" })).toMatchObject({ status: 201, body: { site: "essay", name: "tides", result: "saved" } });
    expect(currentVersion(db, "tides")).toMatchObject({ saved_by: "claude.ai", saver_kind: "agent" });
    for (const extra of [{ kind: "person" }, { saver_kind: "person" }, { approved: true }]) {
      expect((await save("tides", { base_version: null, source: "x", ...extra })).status).toBe(400);
    }
    expect(listVersions(db, "tides")).toHaveLength(1);
  });

  it("keeps the save rules", async () => {
    const first = (await save("tides", { base_version: null, source: "one two\n" })).body.version;
    const second = await save("tides", { base_version: first, changes: [{ old_text: "two", new_text: "three" }] });
    expect(second.status).toBe(201);
    expect(currentVersion(db, "tides")!.source).toBe("one three\n");
    expect(await save("tides", { base_version: first, source: "x" })).toMatchObject({ status: 409, body: { result: "stale", current: { version: second.body.version, source: "one three\n" } } });
    expect(await save("tides", { base_version: second.body.version, source: "one three\n" })).toMatchObject({ status: 200, body: { result: "unchanged" } });
    expect(await save("tides", { base_version: second.body.version, changes: [{ old_text: "nowhere", new_text: "" }] })).toMatchObject({ status: 422, body: { result: "bad-changes" } });
    expect(await save("other", { base_version: "1-x", source: "x" })).toMatchObject({ status: 409, body: { current: null } });
    expect(listVersions(db, "tides")).toHaveLength(2);
  });

  it("saves what a piece is for and its citation settings, but never the credit", async () => {
    const details = { for: { kind: "catalogue", id: "tides" }, stage: "draft", csl: "chicago-author-date", bibtex_content: "@book{a, title={A}}" };
    const first = await save("tides", { base_version: null, source: "one", ...details });
    expect(first.status).toBe(201);
    expect((await call("GET", "pieces/tides")).body).toMatchObject({ source: "one", ...details, credit: null });
    // Settings alone make a version, and what isn't sent stays.
    const second = await save("tides", { base_version: first.body.version, csl: null });
    expect(second.status).toBe(201);
    expect((await call("GET", "pieces/tides")).body).toMatchObject({ source: "one", ...details, csl: null });
    expect((await save("tides", { base_version: first.body.version, source: "x" })).body.current).toMatchObject({ source: "one", ...details, csl: null });

    const credit = { contributors: ["Ana"] };
    expect((await save("tides", { base_version: second.body.version, credit })).status).toBe(400);
    expect((await save("winds", { base_version: null, source: "x", for: details.for })).body.error).toContain("'tides' is already the piece for the catalogue 'tides'");
    expect((await save("winds", { base_version: null, source: "x", for: { kind: "lesson", id: "a" } })).body.error).toContain("catalogue or a puzzle");
    expect(listVersions(db, "tides")).toHaveLength(2);
    expect(currentVersion(db, "winds")).toBeNull();
  });

  it("takes no target on a site whose pieces are for nothing", async () => {
    const blog = await start(KEY, []);
    const body = { saved_by: "claude.ai", base_version: null, source: "x" };
    expect((await call("POST", "pieces/tides", { ...body, for: { kind: "catalogue", id: "tides" } }, {}, blog)).body.error).toContain("leave out 'for'");
    expect((await call("POST", "pieces/tides", body, {}, blog)).status).toBe(201);
  });

  it("refuses what can't be a save", async () => {
    const good = { base_version: null, source: "x" };
    expect((await save("Not A Name", good)).status).toBe(400);
    expect((await save("tides", { source: "x" })).body.error).toContain("base_version");
    expect((await save("tides", { ...good, saved_by: "  " })).status).toBe(400);
    expect((await save("tides", { ...good, changes: [] })).status).toBe(400);
    expect((await save("tides", { base_version: null, source: "x".repeat(MAX_SOURCE + 1) })).body.error).toContain(String(MAX_SOURCE));
    expect((await save("tides", { base_version: null, source: "x".repeat(5 * 1024 * 1024) })).status).toBe(413);
    expect((await call("POST", "pieces/tides", "{")).status).toBe(400);
    expect((await call("POST", "pieces/tides", "{}", { "content-type": "text/plain" })).status).toBe(400);
    expect(currentVersion(db, "tides")).toBeNull();
    expect((await save("tides", { base_version: null, source: "é😀".repeat(MAX_SOURCE / 3) })).status).toBe(201);
  });
});

describe("reading", () => {
  it("lists pieces, the latest saved first", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T00:00:00Z") });
    try {
      const person = { name: "Ana", kind: "person" } as const;
      const one = savePiece(db, "tides", { base_version: null, source: "---\ntitle: Why Tides Turn\n---\nMoon." }, person) as { version: string };
      vi.setSystemTime(new Date("2027-01-02T00:00:00Z"));
      savePiece(db, "clouds", { base_version: null, source: "# Clouds\n100%" }, person);
      vi.setSystemTime(new Date("2027-01-03T00:00:00Z"));
      savePiece(db, "tides", { base_version: one.version, source: "---\ntitle: Why Tides Turn\n---\nSun." }, { name: "claude.ai", kind: "agent" });
    } finally {
      vi.useRealTimers();
    }
    const { status, body } = await call("GET", "pieces");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      site: "essay",
      total: 2,
      pieces: [
        { name: "tides", title: "Why Tides Turn", versions: 2, saved_by: "claude.ai", saver_kind: "agent" },
        { name: "clouds", title: "Clouds", versions: 1, saved_by: "Ana", saver_kind: "person" },
      ],
    });
    expect(JSON.stringify(body)).not.toContain("Sun.");
    const names = async (query: string) => (await call("GET", `pieces?${query}`)).body.pieces.map((p: any) => p.name);
    expect(await names("query=TIDE")).toEqual(["tides"]);
    expect(await names("query=moon")).toEqual([]);
    expect(await names("query=100%25")).toEqual(["clouds"]);
    expect(await names("limit=1&offset=1")).toEqual(["clouds"]);
    expect((await call("GET", "pieces?limit=0")).status).toBe(400);
    expect((await call("GET", "pieces?qurey=x")).status).toBe(400);
  });

  it("finds the piece for a target", async () => {
    await save("why-tides-turn", { base_version: null, source: "x", for: { kind: "catalogue", id: "tides" } });
    await save("tides", { base_version: null, source: "x", for: { kind: "puzzle", id: "tides" } });
    await save("winds", { base_version: null, source: "x" });
    const pieces = async (query: string) => (await call("GET", `pieces?${query}`)).body.pieces.map((p: any) => [p.name, p.for]);
    expect(await pieces("for=catalogue:tides")).toEqual([["why-tides-turn", { kind: "catalogue", id: "tides" }]]);
    expect(await pieces("for=catalogue:winds")).toEqual([]);
    expect(await pieces("query=winds")).toEqual([["winds", null]]);
    for (const bad of ["tides", ":tides", "catalogue:", "a:b:c"]) expect((await call("GET", `pieces?for=${bad}`)).status, bad).toBe(400);
  });

  it("finds a title after long front matter", async () => {
    await save("tides", { base_version: null, source: `---\nnotes: "${"x".repeat(30_000)}"\ntitle: Tides\n---\n` });
    await save("clouds", { base_version: null, source: `${"Text.\n".repeat(5_000)}\n# Clouds\n` });
    expect((await call("GET", "pieces")).body.pieces.map((p: any) => p.title).sort()).toEqual(["Clouds", "Tides"]);
  });

  it("reads a piece, an earlier version and its history", async () => {
    const first = (await save("tides", { base_version: null, source: "one" })).body.version;
    const second = (await save("tides", { base_version: first, source: "two" })).body.version;
    expect((await call("GET", "pieces/tides")).body).toMatchObject({ site: "essay", name: "tides", version: second, current_version: second, source: "two" });
    expect((await call("GET", `pieces/tides?version=${first}`)).body).toMatchObject({ version: first, current_version: second, source: "one" });
    expect((await call("GET", "pieces/tides/versions")).body.versions.map((v: any) => v.version)).toEqual([first, second]);
    for (const path of ["pieces/none", "pieces/none/versions", "pieces/tides?version=9-x", "piecesfoo", "pieces/", "pieces/tides/approve"]) {
      expect((await call("GET", path)).status, path).toBe(404);
    }
    expect((await call("DELETE", "pieces/tides")).status).toBe(405);
  });
});

it("answers the next request on a connection after refusing one it didn't read", async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const send = (method: string, headers: Record<string, string>, body?: Buffer) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({ agent, port, host: "127.0.0.1", method, path: "/api/agent/pieces/tides", headers, timeout: 2000 }, (res) => {
        res.resume().on("end", () => resolve(res.statusCode!));
      });
      req.on("timeout", () => req.destroy(new Error("No answer."))).on("error", reject).end(body);
    });
  const key = { authorization: `Bearer ${KEY}` };
  for (const size of [10, 5 * 1024 * 1024]) {
    const refused: [Record<string, string>, number][] = [[{}, 401], [{ ...key, "content-type": "text/plain" }, 400], [{ ...key, "content-type": "application/json" }, size > 10 ? 413 : 400]];
    for (const [headers, status] of refused) {
      expect(await send("POST", headers, Buffer.alloc(size, "x"))).toBe(status);
      expect(await send("GET", key)).toBe(404);
    }
  }
  agent.destroy();
});

it("answers an address it can't read", async () => {
  const socket = connect(port, "127.0.0.1");
  socket.write("GET // HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n");
  let text = "";
  for await (const chunk of socket) text += chunk;
  expect(text).toMatch(/^HTTP\/1\.1 400 /);
});

it("finds a piece's title", () => {
  const titles: [string, string | null][] = [
    ["---\ntitle: 'One: two'\n---\n# Other", "One: two"],
    ["---\r\ntitle: 1984\r\n---\r\n", "1984"],
    ["---\ntitle: [bad\n---\n# From the heading {#id}\n", "From the heading"],
    ["---\n# a comment\nauthor: Ana\n---\n\n# Heading ##\n", "Heading"],
    ["```sh\n# not this\n```\n# This\n", "This"],
    ["Only text.", null],
    ["", null],
  ];
  for (const [source, title] of titles) expect(titleOf(source), source).toBe(title);
});
