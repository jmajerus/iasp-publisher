import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey, SignJWT } from "jose";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type DB, openDb, SCHEMA_VERSION } from "../src/db.js";
import { createServer } from "../src/server.js";
import { readSettings } from "../src/settings.js";
import { accessSignIn, callerOf } from "../src/sign-in.js";

const TEAM = "https://team.example";
const ENV = {
  PUBLISHER_SITE: "essays",
  PUBLISHER_DB: ":memory:",
  ACCESS_TEAM_DOMAIN: TEAM,
  PUBLISHER_PEOPLE: "Ana Example <ana@example.org>",
};
const people = new Map([["ana@example.org", "Ana <b>"]]);

let signing: CryptoKey;
let keys: JWTVerifyGetKey;
let server: http.Server;
let base: string;
let db: DB;

/** A token as Access makes one. `claims` with undefined take a claim out. */
const token = (claims: Record<string, unknown> = {}, { issuer = TEAM, key = signing, expires = "1h" as string | number } = {}) => {
  const all: Record<string, unknown> = { sub: "subject", email: "ana@example.org", type: "app", ...claims };
  return new SignJWT(Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)))
    .setProtectedHeader({ alg: "RS256", kid: "one" })
    .setIssuer(issuer)
    .setAudience("any-application")
    .setIssuedAt()
    .setExpirationTime(expires)
    .sign(key);
};
const OAUTH = { client_id: "x", client_redirect_uri: "https://claude.ai/api/mcp/auth_callback" };

const listen = async (s: http.Server) => {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const get = async (path: string, assertion?: string, init: RequestInit = {}) => {
  const res = await fetch(base + path, { ...init, headers: assertion === undefined ? {} : { "cf-access-jwt-assertion": assertion } });
  return { status: res.status, headers: res.headers, text: await res.text() };
};

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  signing = pair.privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), alg: "RS256", kid: "one" }] });
  db = openDb(":memory:");
  server = createServer(db, { site: "essays", agentKey: null, targets: [], iaspMcp: null, provenanceMcp: null, ghostDrafts: false }, accessSignIn({ accessTeam: TEAM, people }, keys));
  base = await listen(server);
});
afterAll(() => {
  server.close();
  db.close();
});
afterEach(() => vi.restoreAllMocks());

describe("signing in", () => {
  it("lets a listed person in from a browser, by the name on the list", async () => {
    const page = await get("/", await token({ email: "Ana@Example.org" }));
    expect(page.status).toBe(200);
    expect(page.text).toContain("Signed in as Ana &#60;b&#62;.");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("never takes an agent for the person it works for", async () => {
    for (const oauth of [OAUTH, {}, null, "odd"]) expect((await get("/", await token({ oauth }))).status, JSON.stringify(oauth)).toBe(403);
    expect(callerOf({ email: "ana@example.org", oauth: OAUTH }, people)).toEqual({ kind: "agent", for: "Ana <b>", client: "claude.ai" });
    expect(callerOf({ email: "ana@example.org", oauth: { client_redirect_uri: "not an address" } }, people)).toMatchObject({ kind: "agent", client: null });
  });

  it("needs a sign-in on the LAN too, and gives nothing away without one", async () => {
    for (const path of ["/", "/no-such-page"]) expect((await get(path)).status).toBe(401);
    expect((await get("/no-such-page", await token())).status).toBe(404);
  });

  it("refuses a token that is wrong in any way", async () => {
    const other = (await generateKeyPair("RS256")).privateKey;
    const [head, , signature] = (await token()).split(".");
    const forged = [head, Buffer.from(JSON.stringify({ iss: TEAM, sub: "x", email: "ana@example.org", iat: 1, exp: 9e9 })).toString("base64url"), signature].join(".");
    const unsigned = `${Buffer.from('{"alg":"none"}').toString("base64url")}.${forged.split(".")[1]}.`;
    const bad = {
      empty: "",
      garbage: "x.y.z",
      forged,
      unsigned,
      "another team's": await token({}, { issuer: "https://other.example" }),
      "another key's": await token({}, { key: other }),
      expired: await token({}, { expires: Math.floor(Date.now() / 1000) - 60 }),
      "without a subject": await token({ sub: undefined }),
      "a stranger's": await token({ email: "ben@example.org" }),
      "a service's": await token({ email: undefined, common_name: "service.access" }),
    };
    for (const [name, assertion] of Object.entries(bad)) expect((await get("/", assertion)).status, name).toBe(403);
  });

  it("says so when the keys can't be fetched, instead of calling the sign-in wrong", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = http.createServer((_, res) => void res.writeHead(500).end());
    const broken = { "no answer": "http://127.0.0.1:1", "an error": await listen(down) };
    const { createRemoteJWKSet } = await import("jose");
    for (const [name, address] of Object.entries(broken)) {
      const signIn = accessSignIn({ accessTeam: TEAM, people }, createRemoteJWKSet(new URL(address)));
      const req = { headers: { "cf-access-jwt-assertion": await token() } } as unknown as http.IncomingMessage;
      await expect(signIn(req), name).rejects.toMatchObject({ status: 503 });
    }
    expect(log).toHaveBeenCalledTimes(2);
    down.close();
  });
});

describe("the server", () => {
  it("answers /health without a sign-in", async () => {
    const health = await get("/health");
    expect([health.status, JSON.parse(health.text)]).toEqual([200, { ok: true, site: "essays", release: null, schema: SCHEMA_VERSION }]);
    expect((await get("/health", undefined, { method: "HEAD" })).text).toBe("");
    expect((await get("/health", undefined, { method: "POST" })).status).toBe(405);
    expect((await get("/", await token(), { method: "POST" })).status).toBe(405);
  });

  it("isn't healthy when its database can't be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const closed = openDb(":memory:");
    closed.close();
    const broken = createServer(closed, { site: "essays", agentKey: null, targets: [], iaspMcp: null, provenanceMcp: null, ghostDrafts: false }, async () => ({ kind: "person", name: "Ana", email: "a@b" }));
    const res = await fetch(`${await listen(broken)}/health`);
    expect([res.status, ((await res.json()) as { ok: boolean }).ok]).toEqual([503, false]);
    broken.close();
  });

  it("starts from its settings, and closes its database when told to stop", async () => {
    const folder = mkdtempSync(join(tmpdir(), "iasp-publisher-"));
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
      env: { PATH: process.env.PATH, ...ENV, PUBLISHER_DB: join(folder, "essays.db"), PUBLISHER_PORT: "0" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    try {
      let said = "";
      for await (const chunk of child.stderr) {
        said += chunk;
        const port = /127\.0\.0\.1:(\d+)/.exec(said)?.[1];
        if (!port) continue;
        expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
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
      database: ":memory:",
      host: "127.0.0.1",
      port: 8000,
      accessTeam: TEAM,
      people: expect.any(Map),
      agentKey: null,
      targets: [],
      iaspMcp: null,
      provenanceMcp: null,
      ghostDrafts: false,
    });
    expect(readSettings({ ...ENV, IASP_MCP_URL: "http://iasp-mcp.localdomain:8000/" }).iaspMcp).toBe("http://iasp-mcp.localdomain:8000");
    expect(readSettings({ ...ENV, PUBLISHER_TARGETS: "catalogue, puzzle,catalogue" }).targets).toEqual(["catalogue", "puzzle"]);
    const { people: read } = readSettings({ ...ENV, PUBLISHER_PEOPLE: "Ana Example <Ana@example.org>, Ben <ben@example.org>," });
    expect([...read]).toEqual([["ana@example.org", "Ana Example"], ["ben@example.org", "Ben"]]);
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
    expect(complaints({})).toEqual(["PUBLISHER_SITE", "PUBLISHER_DB", "ACCESS_TEAM_DOMAIN", "PUBLISHER_PEOPLE"]);
    for (const team of ["team.example", "http://team.example", "https://team.example/x", "https://u@team.example"]) expect(complaints({ ...ENV, ACCESS_TEAM_DOMAIN: team }), team).toEqual(["ACCESS_TEAM_DOMAIN"]);
    for (const list of ["ana@example.org", "<ana@example.org>", "Ana <ana>", "Ana <a@b.c>, Ben <A@b.c>"]) expect(complaints({ ...ENV, PUBLISHER_PEOPLE: list }), list).toEqual(["PUBLISHER_PEOPLE"]);
    for (const port of ["x", "-1", "70000", "1.5"]) expect(complaints({ ...ENV, PUBLISHER_PORT: port }), port).toEqual(["PUBLISHER_PORT"]);
    for (const url of ["iasp-mcp:8000", "http://iasp-mcp:8000/mcp", "file:///x"]) expect(complaints({ ...ENV, IASP_MCP_URL: url }), url).toEqual(["IASP_MCP_URL"]);
    expect(complaints({ ...ENV, PROVENANCE_MCP_URL: "provenance-mcp:8000" })).toEqual(["PROVENANCE_MCP_URL"]);
    expect(complaints({ ...ENV, GHOST_DRAFTS: "yes" })).toEqual(["GHOST_DRAFTS"]);
    expect(complaints({ ...ENV, GHOST_DRAFTS: "on" })).toEqual(["GHOST_DRAFTS"]);
    expect(readSettings({ ...ENV, GHOST_DRAFTS: "on", IASP_MCP_URL: "http://iasp-mcp:8000" }).ghostDrafts).toBe(true);
    for (const targets of ["Catalogue", "a b", "a:b"]) expect(complaints({ ...ENV, PUBLISHER_TARGETS: targets }), targets).toEqual(["PUBLISHER_TARGETS"]);
  });
});
