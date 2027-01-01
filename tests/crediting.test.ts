import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Client, earnsCredit, waitingCredits } from "../src/crediting.js";
import { type DB, openDb } from "../src/db.js";
import { type Iasp, iaspAt } from "../src/iasp.js";
import { currentVersion, listVersions, savePiece } from "../src/pieces.js";
import { type Provenance, provenanceAt } from "../src/provenance.js";
import { listReviews } from "../src/reviews.js";
import { createServer } from "../src/server.js";
import { signedInAs } from "./signed-in.js";

const KEY = "k".repeat(64);
const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));
afterEach(() => vi.restoreAllMocks());
const listen = async (server: http.Server) => {
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  return (server.address() as AddressInfo).port;
};
const claude: Client = { userAgent: "Claude-User", oauth: { redirectUri: "https://claude.ai" } };
const codex: Client = { clientInfo: { name: "codex-mcp-client" } };
const PROSE = "The Moon pulls the sea into two bulges, and the Earth turns beneath them. ".repeat(4);

let db: DB;
let port: number;
let person: string | null;
/** Credits each client under its own name, as long as it is up. */
let up: boolean;
const stamp = vi.fn<Provenance["stamp"]>(async (credit, client) => {
  if (!up) return null;
  const contributors = (credit?.contributors as unknown[] | undefined) ?? [];
  const name = client.clientInfo?.name ?? client.oauth?.redirectUri ?? "generative assistance";
  return { ...credit, contributors: contributors.some((c) => (c as { name?: string }).name === name) ? contributors : [...contributors, { name, kind: "generative" }] };
});
const others = { edit: async () => null, element: async () => null };
const start = async (credits: boolean) =>
  (port = await listen(createServer(db, { site: "essay", agentKey: KEY, appKeys: [], targets: ["catalogue"], iaspMcp: null, provenanceMcp: null, ghostDrafts: false, byHand: [], ghostPublishKey: null }, signedInAs(() => person), iaspAt(null) as Iasp, credits ? { stamp, ...others } : null)));
const save = async (body: object, client?: unknown) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/agent/pieces/tides`, {
    method: "POST",
    headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ saved_by: "agent through claude.ai", ...(client === undefined ? {} : { client }), ...body }),
  });
  return { status: res.status, body: (await res.json()) as any };
};
const page = async (fields?: Record<string, string>) => {
  const res = await fetch(`http://127.0.0.1:${port}/pieces/tides/review`, {
    redirect: "manual",
    ...(fields && { method: "POST", body: new URLSearchParams(fields), headers: { "sec-fetch-site": "same-origin" } }),
  });
  return { status: res.status, text: (await res.text()).replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))) };
};
const names = () => (currentVersion(db, "tides")!.credit?.contributors as { name: string }[] | undefined)?.map((c) => c.name) ?? null;

beforeEach(async () => {
  db = openDb(":memory:");
  person = "Ana";
  up = true;
  stamp.mockClear();
  await start(true);
});

describe("an agent's save", () => {
  it("credits the agent, in the version it saves", async () => {
    const first = await save({ base_version: null, source: "Short.\n" }, claude);
    expect([first.status, names(), currentVersion(db, "tides")!.number]).toEqual([201, ["https://claude.ai"], 1]);
    expect(stamp.mock.calls[0].slice(0, 2)).toEqual([null, claude]);
    // Another agent joins it, and what a person set stays.
    const mine = savePiece(db, "tides", { base_version: first.body.version, credit: { contributors: [{ name: "Ana" }, { name: "https://claude.ai", kind: "generative" }], reviewedBy: "Ana" } }, { name: "Ana", kind: "person" });
    await save({ base_version: (mine as { version: string }).version, source: `Short.\n\n${PROSE}\n` }, codex);
    expect(names()).toEqual(["Ana", "https://claude.ai", "codex-mcp-client"]);
    expect(currentVersion(db, "tides")!.credit!.reviewedBy).toBe("Ana");
    expect(waitingCredits(db, "tides")).toEqual([]);
  });

  it("earns no credit by a small change, a setting, or a save that isn't made", async () => {
    const mine = savePiece(db, "tides", { base_version: null, source: `${PROSE}\n` }, { name: "Ana", kind: "person" }) as { version: string };
    const typo = await save({ base_version: mine.version, changes: [{ old_text: `${PROSE}\n`, new_text: `${PROSE}Really.\n` }] }, claude);
    const styled = await save({ base_version: typo.body.version, csl: "apa" }, claude);
    expect((await save({ base_version: styled.body.version, source: `${PROSE}Really.\n` }, claude)).body.result).toBe("unchanged");
    expect((await save({ base_version: mine.version, source: "Other.\n" }, claude)).body.result).toBe("stale");
    expect((await save({ base_version: styled.body.version, changes: [{ old_text: "nowhere", new_text: "" }] }, claude)).status).toBe(422);
    expect([names(), stamp.mock.calls.length]).toEqual([null, 0]);
  });

  it("isn't credited when it is refused, and leaves nothing behind", async () => {
    savePiece(db, "waves", { base_version: null, source: "w\n", for: { kind: "catalogue", id: "sea" } }, { name: "Ana", kind: "person" }, ["catalogue"]);
    const refused = [{ for: { kind: "catalogue", id: "sea" } }, { for: { kind: "poem", id: "x" } }, { csl: "../x" }, { source: "x".repeat(500_001) }, { source: "\ud800" }];
    for (const body of refused) expect((await save({ base_version: null, source: "x\n", ...body }, claude)).status, JSON.stringify(body).slice(0, 60)).toBe(400);
    expect((await save({ base_version: "1-x", source: PROSE }, claude)).body).toMatchObject({ result: "stale", current: null });
    expect([stamp.mock.calls.length, currentVersion(db, "tides"), db.prepare("SELECT count(*) FROM pieces").pluck().get()]).toEqual([0, null, 1]);
  });

  it("is stale when someone saves while the agent is being credited", async () => {
    const { version } = savePiece(db, "tides", { base_version: null, source: "One.\n" }, { name: "Ana", kind: "person" }) as { version: string };
    stamp.mockImplementationOnce(async () => {
      savePiece(db, "tides", { base_version: version, credit: { contributors: ["Ana"] } }, { name: "Ana", kind: "person" });
      return { contributors: ["Claude"] };
    });
    expect((await save({ base_version: version, source: PROSE }, claude)).body).toMatchObject({ result: "stale", current: { credit: { contributors: ["Ana"] } } });
    expect(listVersions(db, "tides")).toHaveLength(2);
  });

  it("can't say who is credited, and what else it says of its client is dropped", async () => {
    expect((await save({ base_version: null, source: "x\n", credit: { contributors: ["Me"] } }, claude)).status).toBe(400);
    expect((await save({ base_version: null, source: "x\n" }, { userAgent: 5 })).status).toBe(400);
    up = false;
    await save({ base_version: null, source: "x\n" }, { ...claude, email: "ana@example.org", oauth: { ...claude.oauth, sub: "s" } });
    expect(waitingCredits(db, "tides")).toEqual([expect.objectContaining({ client: claude, saved_by: "agent through claude.ai" })]);
    expect(JSON.stringify(db.prepare("SELECT * FROM waiting_credits").all())).not.toMatch(/ana@|sub/);
  });

  it("without a client's description is credited as unnamed", async () => {
    await save({ base_version: null, source: "x\n" });
    expect(names()).toEqual(["generative assistance"]);
  });

  it("goes uncredited on a site that isn't set up for it", async () => {
    await start(false);
    expect((await save({ base_version: null, source: "x\n" }, claude)).status).toBe(201);
    expect([names(), waitingCredits(db, "tides")]).toEqual([null, []]);
  });
});

describe("while provenance-mcp is down", () => {
  let last: string;
  beforeEach(async () => {
    up = false;
    last = (await save({ base_version: null, source: "x\n" }, claude)).body.version;
    last = (await save({ base_version: last, source: PROSE }, claude)).body.version; // the same client waits once
    last = (await save({ base_version: last, source: `${PROSE}\n\n${PROSE}` }, codex)).body.version;
    expect([names(), waitingCredits(db, "tides").map((w) => w.client)]).toEqual([null, [claude, codex]]);
  });

  it("the piece can't be sent, until a person has the credit recorded", async () => {
    const shown = await page();
    expect(shown.text).toContain("The credit doesn't name every agent yet");
    const refused = await page({ do: "send", version: last });
    expect([refused.status, refused.text.includes("record the credit first"), listReviews(db, "tides").length]).toEqual([409, true, 0]);
    const still = await page({ do: "credit" });
    expect([still.status, still.text.includes("provenance-mcp can't be reached right now"), currentVersion(db, "tides")!.version]).toEqual([409, true, last]);

    up = true;
    expect((await page({ do: "credit" })).status).toBe(303);
    const now = currentVersion(db, "tides")!;
    expect([names(), now.saved_by, now.saver_kind, now.source]).toEqual([["https://claude.ai", "codex-mcp-client"], "Ana", "person", `${PROSE}\n\n${PROSE}`]);
    expect((await page()).text).not.toContain("every agent yet");
    expect((await page({ do: "credit" })).status).toBe(303); // pressed twice
    expect(currentVersion(db, "tides")!.version).toBe(now.version);
    expect((await page({ do: "send", version: now.version })).status).toBe(303);
  });

  it("the next save that earns credit brings the others with it", async () => {
    up = true;
    await save({ base_version: last, source: "Rewritten.\n" }, { clientInfo: { name: "cursor-vscode" } });
    expect([names(), waitingCredits(db, "tides")]).toEqual([["https://claude.ai", "codex-mcp-client", "cursor-vscode"], []]);
  });

  it("keeps who it has got to when it goes down again", async () => {
    stamp.mockImplementationOnce(async () => ({ contributors: ["Claude"] }));
    await save({ base_version: last, source: "Rewritten.\n" }, claude);
    expect([currentVersion(db, "tides")!.credit, waitingCredits(db, "tides").map((w) => w.client)]).toEqual([{ contributors: ["Claude"] }, [codex, claude]]);
  });
});

it("measures a change by the words that are new or gone, not by those that moved", () => {
  const paragraphs = [PROSE, "Sailors knew it long before.", "Newton explained it."];
  const text = paragraphs.join("\n\n");
  expect(earnsCredit(null, "x")).toBe(true);
  expect(earnsCredit(text, paragraphs.toReversed().join("\n\n"))).toBe(false);
  expect(earnsCredit(text, text.replace("Newton", "Kepler"))).toBe(false);
  expect(earnsCredit(text, `${text} ${"new ".repeat(80)}`)).toBe(true);
  expect(earnsCredit(text, "Newton explained it.")).toBe(true); // cutting is editing too
});

describe("provenance-mcp", () => {
  const signal = () => AbortSignal.timeout(300);
  const service = async (reply: (res: http.ServerResponse) => void, asked: unknown[] = []) =>
    provenanceAt(
      `http://127.0.0.1:${await listen(
        http.createServer(async (req, res) => {
          let body = "";
          for await (const chunk of req) body += chunk;
          asked.push([req.method, req.url, JSON.parse(body)]);
          reply(res);
        }),
      )}`,
    )!.stamp;

  it("is asked in the form that essays keep their credit in", async () => {
    const asked: unknown[] = [];
    const credit = { contributors: [{ name: "Claude", kind: "generative" }], collaboration: "ai" };
    const real = await service((res) => res.end(JSON.stringify({ client: {}, provenance: credit, changed: true })), asked);
    expect(await real(null, claude, signal())).toEqual(credit);
    expect(asked).toEqual([
      ["POST", "/api/stamp", { app: "iasp-publisher", tool: "save_piece", creditWorthy: true, mixedDefault: "aiPrimary", modelForm: "label", storeKind: true, provenance: {}, frame: claude }],
    ]);
  });

  it("isn't believed when it fails, stays silent or answers oddly", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const replies: ((res: http.ServerResponse) => void)[] = [(res) => res.writeHead(500).end("{}"), (res) => res.end("no"), (res) => res.end("null"), (res) => res.end('{"provenance":{}}'), (res) => res.end(JSON.stringify({ provenance: { contributors: ["Claude"], more: "x".repeat(50_000) } })), () => {}];
    for (const reply of replies) expect(await (await service(reply))(null, claude, signal())).toBeNull();
    expect(await provenanceAt("http://127.0.0.1:1")!.stamp(null, claude, signal())).toBeNull();
    expect(provenanceAt(null)).toBeNull();
  });
});
