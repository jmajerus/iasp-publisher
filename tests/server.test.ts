import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type DB, openDb, SCHEMA_VERSION } from "../src/db.js";
import { createServer } from "../src/server.js";
import { readSettings } from "../src/settings.js";
import { keySignIn } from "../src/sign-in.js";
import { signedInAs } from "./signed-in.js";

const ADMIN_KEY = "a".repeat(64);
const AGENT_KEY = "k".repeat(64);
const ENV = { PUBLISHER_SITE: "essays", PUBLISHER_DB: ":memory:", PUBLISHER_ADMIN_KEY: ADMIN_KEY, PUBLISHER_AUTHOR_NAME: "Ana Example" };
const who = { site: "essays", adminKey: ADMIN_KEY, authorName: "Ana <b>" };

let server: http.Server;
let base: string;
let db: DB;

const listen = async (s: http.Server) => {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const ask = async (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => {
  const res = await fetch(base + path, { redirect: "manual", ...init, headers });
  return { status: res.status, headers: res.headers, text: await res.text() };
};
/** Sends a form as a browser does over plain HTTP, where it gives no Sec-Fetch-Site. */
const post = (path: string, fields: Record<string, string> = {}, headers: Record<string, string> = {}) =>
  ask(path, { origin: base, ...headers }, { method: "POST", body: new URLSearchParams(fields) });
const cookieOf = (key: string, settings = who) => keySignIn(settings).cookie(key)?.split(";")[0] ?? "";
const signedIn = { cookie: cookieOf(ADMIN_KEY) };

beforeAll(async () => {
  db = openDb(":memory:");
  server = createServer(db, { site: "essays", agentKey: AGENT_KEY, appKeys: [], targets: [], iaspMcp: null, provenanceMcp: null, ghostDrafts: false, byHand: [], ghostPublishKey: null }, keySignIn(who));
  base = await listen(server);
});
afterAll(() => {
  server.close();
  db.close();
});
afterEach(() => vi.restoreAllMocks());

describe("signing in", () => {
  it("takes the site's key once, and then the cookie", async () => {
    const asked = await ask("/pieces/tides?version=1-a");
    expect(asked.status).toBe(401);
    expect(asked.text).toContain('name="next" value="/pieces/tides?version=1-a"');
    const got = await post("/sign-in", { key: ` ${ADMIN_KEY}\n`, next: "/pieces/tides?version=1-a" });
    expect([got.status, got.headers.get("location")]).toEqual([303, "/pieces/tides?version=1-a"]);
    const cookie = got.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^publisher_session=\d+\.[0-9a-f]{64}; Max-Age=31536000; Path=\/; HttpOnly; SameSite=Lax$/);
    expect(cookie).not.toContain(ADMIN_KEY);

    const page = await ask("/", { cookie: `other=1; ${cookie.split(";")[0]}` });
    expect(page.status).toBe(200);
    expect(page.text).toContain("Signed in as Ana &#60;b&#62;.");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect((await ask("/sign-in", signedIn)).headers.get("location")).toBe("/");
    const out = await post("/sign-out", {}, signedIn);
    expect([out.status, out.headers.get("set-cookie")]).toEqual([303, expect.stringContaining("publisher_session=; Max-Age=0;")]);
  });

  it("gives nothing away without it, on the local network too", async () => {
    const pages = [await ask("/"), await ask("/no-such-page"), await ask("/pieces/tides"), await ask("/elements/provenance-editor.js")];
    expect(new Set(pages.map((p) => p.text.replace(/name="next" value="[^"]*"/, ""))).size).toBe(1);
    expect(new Set(pages.map((p) => p.status))).toEqual(new Set([401]));
    expect((await ask("/no-such-page", signedIn)).status).toBe(404);
  });

  it("refuses any other key or cookie, the agents' included", async () => {
    for (const key of ["", "x", AGENT_KEY, ADMIN_KEY.slice(1), signedIn.cookie.split("=")[1]]) {
      const got = await post("/sign-in", { key });
      expect([got.status, got.headers.get("set-cookie"), got.text.includes("That isn&#39;t this site&#39;s key.")], key).toEqual([401, null, true]);
    }
    const cookies = ["publisher_session=", `publisher_session=${ADMIN_KEY}`, `x${signedIn.cookie}`, `${signedIn.cookie}0`, cookieOf("b".repeat(64), { ...who, adminKey: "b".repeat(64) }), cookieOf(ADMIN_KEY, { ...who, site: "blog" })];
    for (const cookie of cookies) expect((await ask("/", { cookie })).status, cookie).toBe(401);
    for (const key of [AGENT_KEY, ADMIN_KEY]) expect((await ask("/", { authorization: `Bearer ${key}` })).status).toBe(401);
  });

  it("ends after a year, whatever the browser does with the cookie", async () => {
    const [ends, signature] = signedIn.cookie.split("=")[1].split(".");
    expect((await ask("/", { cookie: `publisher_session=${Number(ends) + 1}.${signature}` })).status).toBe(401);
    const clock = vi.spyOn(Date, "now");
    for (const [at, status] of [[Number(ends) - 1, 200], [Number(ends), 401]]) {
      clock.mockReturnValue(at * 1000);
      expect((await ask("/", signedIn)).status).toBe(status);
    }
  });

  it("goes on to an address of this site only", async () => {
    for (const next of ["https://other.example/", "//other.example", "/\\\\other.example", "/.//other.example", "javascript:alert(1)", "http://", ""]) {
      expect((await post("/sign-in", { key: ADMIN_KEY, next })).headers.get("location"), next).toBe("/");
    }
  });

  it("takes forms from its own pages only, with or without Sec-Fetch-Site", async () => {
    const { host } = new URL(base);
    const cases: [Record<string, string>, number][] = [
      [{ origin: `http://${host}` }, 303],
      [{ origin: "http://other.example" }, 403],
      [{ origin: `https://${host}` }, 403],
      [{ origin: `http://${host}.other.example` }, 403],
      [{ origin: "http://127.0.0.1:1" }, 403],
      [{ origin: "null" }, 403],
      [{ origin: "" }, 403],
      [{ "sec-fetch-site": "same-origin" }, 303],
      [{ "sec-fetch-site": "cross-site", origin: `http://${host}` }, 403],
    ];
    for (const [headers, status] of cases) expect((await post("/sign-in", { key: ADMIN_KEY }, headers)).status, JSON.stringify(headers)).toBe(status);
    expect((await post("/sign-out", {}, { origin: "http://other.example" })).status).toBe(403);
  });

  it("says that nothing was saved when the sign-in is gone", async () => {
    const got = await post("/pieces/tides/edit", { source: "x" });
    expect(got.status).toBe(401);
    expect(got.text).toContain("nothing was saved");
    expect(got.text).toContain('target="_blank"');
  });
});

describe("the server", () => {
  it("answers /health without a sign-in", async () => {
    const health = await ask("/health");
    expect([health.status, JSON.parse(health.text)]).toEqual([200, { ok: true, service: "iasp-publisher", site: "essays", release: null, schema: SCHEMA_VERSION, published: 0 }]);
    expect((await ask("/health", {}, { method: "HEAD" })).text).toBe("");
    expect((await ask("/health", {}, { method: "POST" })).status).toBe(405);
    expect((await post("/", {}, signedIn)).status).toBe(405);
  });

  it("refuses whatever came through Cloudflare, whoever sent it", async () => {
    for (const header of ["cf-ray", "cf-connecting-ip"]) {
      for (const path of ["/", "/health", "/api/agent/pieces"]) expect((await ask(path, { ...signedIn, authorization: `Bearer ${AGENT_KEY}`, [header]: "1" })).status, path).toBe(403);
    }
  });

  it("isn't healthy when its database can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const closed = openDb(":memory:");
    closed.close();
    const broken = createServer(closed, { site: "essays", agentKey: null, appKeys: [], targets: [], iaspMcp: null, provenanceMcp: null, ghostDrafts: false, byHand: [], ghostPublishKey: null }, signedInAs(() => "Ana"));
    const res = await fetch(`${await listen(broken)}/health`);
    expect([res.status, ((await res.json()) as { ok: boolean }).ok]).toEqual([503, false]);
    broken.close();
  });

  it("starts from its settings, and closes its database when told to stop", async () => {
    const folder = mkdtempSync(join(tmpdir(), "iasp-publisher-"));
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
      env: { PATH: process.env.PATH, ...ENV, PUBLISHER_DB: join(folder, "essays.db"), PUBLISHER_PORT: "0", PUBLISHER_PUBLIC_PORT: "0", PUBLISHER_TITLE: "Ana's essays" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    try {
      let said = "";
      for await (const chunk of child.stderr) {
        said += chunk;
        const [port, open] = ["listening", "public page"].map((name) => new RegExp(`${name} on 127\\.0\\.0\\.1:(\\d+)`).exec(said)?.[1]);
        if (!port || !open) continue;
        expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
        expect(await (await fetch(`http://127.0.0.1:${open}/`)).text()).toContain("<h1>Ana&#39;s essays</h1>");
        child.kill("SIGTERM");
        break;
      }
      const [code] = child.exitCode === null ? await once(child, "exit") : [child.exitCode];
      expect([code, said]).toEqual([0, expect.stringContaining("essays is listening on")]);
      expect(readdirSync(folder)).toEqual(["essays.db"]); // closing the database clears its working files away
    } finally {
      child.kill("SIGKILL");
      rmSync(folder, { recursive: true, force: true });
    }
  }, 15_000);
});

describe("settings", () => {
  it("are read, with defaults that reach this machine only", () => {
    expect(readSettings(ENV)).toEqual({
      site: "essays",
      title: "essays",
      database: ":memory:",
      host: "127.0.0.1",
      port: 8000,
      publicPort: null,
      adminKey: ADMIN_KEY,
      authorName: "Ana Example",
      agentKey: null,
      appKeys: [],
      targets: [],
      iaspMcp: null,
      provenanceMcp: null,
      ghostDrafts: false,
      ghostPublishKey: null,
      byHand: [],
    });
    expect(readSettings({ ...ENV, IASP_MCP_URL: "http://iasp-mcp.localdomain:8000/" }).iaspMcp).toBe("http://iasp-mcp.localdomain:8000");
    expect(readSettings({ ...ENV, PUBLISHER_TARGETS: "catalogue, puzzle,catalogue" }).targets).toEqual(["catalogue", "puzzle"]);
  });

  it("are all reported when they are missing or wrong", () => {
    const complaints = (env: NodeJS.ProcessEnv) => {
      try {
        readSettings(env);
        return [];
      } catch (error) {
        return (error as Error).message.split("\n").map((line) => line.split(":")[0]);
      }
    };
    expect(complaints({})).toEqual(["PUBLISHER_SITE", "PUBLISHER_DB", "PUBLISHER_ADMIN_KEY", "PUBLISHER_AUTHOR_NAME"]);
    for (const key of ["a".repeat(31), `${"a".repeat(32)} b`]) expect(complaints({ ...ENV, PUBLISHER_ADMIN_KEY: key }), key).toEqual(["PUBLISHER_ADMIN_KEY"]);
    expect(complaints({ ...ENV, PUBLISHER_AGENT_KEY: ADMIN_KEY })).toEqual(["PUBLISHER_AGENT_KEY"]);
    for (const port of ["x", "-1", "70000", "1.5"]) expect(complaints({ ...ENV, PUBLISHER_PORT: port }), port).toEqual(["PUBLISHER_PORT"]);
    for (const url of ["iasp-mcp:8000", "http://iasp-mcp:8000/mcp", "file:///x"]) expect(complaints({ ...ENV, IASP_MCP_URL: url }), url).toEqual(["IASP_MCP_URL"]);
    expect(complaints({ ...ENV, PROVENANCE_MCP_URL: "provenance-mcp:8000" })).toEqual(["PROVENANCE_MCP_URL"]);
    expect(complaints({ ...ENV, GHOST_DRAFTS: "yes" })).toEqual(["GHOST_DRAFTS"]);
    expect(complaints({ ...ENV, GHOST_DRAFTS: "on" })).toEqual(["GHOST_DRAFTS"]);
    expect(readSettings({ ...ENV, GHOST_DRAFTS: "on", IASP_MCP_URL: "http://iasp-mcp:8000" }).ghostDrafts).toBe(true);
    const ghost = { ...ENV, GHOST_DRAFTS: "on", IASP_MCP_URL: "http://iasp-mcp:8000", PUBLISHER_AGENT_KEY: "a".repeat(32) };
    expect(readSettings({ ...ghost, GHOST_PUBLISH_KEY: "g".repeat(32) }).ghostPublishKey).toBe("g".repeat(32));
    for (const key of ["short", ADMIN_KEY, ghost.PUBLISHER_AGENT_KEY]) expect(complaints({ ...ghost, GHOST_PUBLISH_KEY: key }), key).toEqual(["GHOST_PUBLISH_KEY"]);
    expect(complaints({ ...ghost, GHOST_DRAFTS: "off", GHOST_PUBLISH_KEY: "g".repeat(32) })).toEqual(["GHOST_PUBLISH_KEY"]);
    const apps = { ...ENV, PUBLISHER_AGENT_KEY: "a".repeat(32), PUBLISHER_APP_KEYS: `Concept Clusters=${"c".repeat(32)}, Other = ${"o".repeat(32)},` };
    expect(readSettings(apps).appKeys).toEqual([{ name: "Concept Clusters", key: "c".repeat(32) }, { name: "Other", key: "o".repeat(32) }]);
    const c = "c".repeat(32);
    for (const keys of ["x", c, `=${c}`, "A=short", `A=${ADMIN_KEY}`, `A=${apps.PUBLISHER_AGENT_KEY}`, `A=${c},B=${c}`, `A=${c},a=${"b".repeat(32)}`, `${"n".repeat(51)}=${c}`]) expect(complaints({ ...apps, PUBLISHER_APP_KEYS: keys }), keys).toEqual(["PUBLISHER_APP_KEYS"]);
    expect(complaints({ ...ghost, PUBLISHER_APP_KEYS: `A=${c}`, GHOST_PUBLISH_KEY: c })).toEqual(["GHOST_PUBLISH_KEY"]);
    for (const places of ["Substack, substack", "ghost", "x".repeat(51)]) expect(complaints({ ...ENV, PUBLISHER_BY_HAND: places }), places).toEqual(["PUBLISHER_BY_HAND"]);
    expect(readSettings({ ...ENV, PUBLISHER_BY_HAND: "Substack, Ana's letter," }).byHand).toEqual(["Substack", "Ana's letter"]);
    for (const targets of ["Catalogue", "a b", "a:b"]) expect(complaints({ ...ENV, PUBLISHER_TARGETS: targets }), targets).toEqual(["PUBLISHER_TARGETS"]);
  });
});
