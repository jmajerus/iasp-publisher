import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { currentVersion, savePiece } from "../src/pieces.js";
import { type Provenance, provenanceAt } from "../src/provenance.js";
import { iaspAt } from "../src/iasp.js";
import { createServer } from "../src/server.js";
import type { Caller } from "../src/sign-in.js";

const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => (s.closeAllConnections(), s.close())));
afterEach(() => vi.restoreAllMocks());
const listen = async (server: http.Server) => {
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const CLAUDE = { contributors: [{ name: "Claude", kind: "generative" }], collaboration: "ai" };
const WITH_ANA = { contributors: [...CLAUDE.contributors, { name: "Ana", kind: "human" }], collaboration: "humanPrimary" };
const FIELDS = { part: "humanPrimary" };
const ana = { name: "Ana", kind: "person" } as const;
const provenance = { stamp: vi.fn<Provenance["stamp"]>(), edit: vi.fn<Provenance["edit"]>(), element: vi.fn<Provenance["element"]>() };

let db: DB;
let base: string;
let caller: Caller;
let first: string;
const start = async (by: Provenance | null) =>
  (base = await listen(createServer(db, { site: "essay", agentKey: null, targets: [], iaspMcp: null, provenanceMcp: null, ghostDrafts: false }, async () => caller, iaspAt(null), by)));
const ask = async (path: string, init: RequestInit = {}) => {
  const res = await fetch(base + path, { redirect: "manual", ...init });
  return { status: res.status, headers: res.headers, text: (await res.text()).replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))) };
};
const PAGE = "/pieces/tides/credit";
const save = (fields: string | null, base_version = first, from = "same-origin") =>
  ask(PAGE, { method: "POST", headers: { "sec-fetch-site": from }, body: new URLSearchParams({ base_version, ...(fields !== null && { fields }) }) });
const preview = (body: string, headers: Record<string, string> = {}) =>
  ask("/credit/preview", { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", ...headers }, body });
const put = (request: object) => (savePiece(db, "tides", { base_version: currentVersion(db, "tides")?.version ?? null, ...request }, ana) as { version: string }).version;
const now = () => currentVersion(db, "tides")!;

beforeEach(async () => {
  db = openDb(":memory:");
  caller = { kind: "person", name: "Ana", email: "ana@example.org" };
  for (const f of Object.values(provenance)) f.mockReset();
  provenance.edit.mockResolvedValue({ status: 200, body: { provenance: WITH_ANA, changed: true, view: {} } });
  provenance.element.mockResolvedValue("export {};");
  first = put({ source: "# Tides\n", credit: CLAUDE });
  await start(provenance);
});

describe("the credit page", () => {
  it("has provenance-mcp's editor, which talks only to this site", async () => {
    const shown = await ask(PAGE);
    expect(shown.status).toBe(200);
    for (const part of [`provenance="${JSON.stringify(CLAUDE)}"`, 'endpoint="/credit/preview"', '<script type="module" src="/elements/provenance-editor.js">', "Claude (generative)"]) expect(shown.text).toContain(part);
    expect(shown.headers.get("content-security-policy")).toMatch(/default-src 'none'; script-src 'self';.* connect-src 'self';/);
    expect((await ask("/pieces/tides")).text).toContain(`href="${PAGE}"`);
    const script = await ask("/elements/provenance-editor.js");
    expect([script.status, script.headers.get("content-type"), script.text]).toEqual([200, "text/javascript; charset=utf-8", "export {};"]);
    for (const path of ["/pieces/none/credit", "/pieces/No/credit"]) expect((await ask(path)).status).toBe(404);
  });

  it("answers the editor with the name of who is signed in, whatever the browser says", async () => {
    const got = await preview(JSON.stringify({ provenance: CLAUDE, fields: FIELDS, options: { authorName: "Forged" } }));
    expect([got.status, JSON.parse(got.text)]).toEqual([200, { provenance: WITH_ANA, changed: true, view: {} }]);
    expect(provenance.edit.mock.calls).toEqual([[CLAUDE, FIELDS, "Ana"]]);
    provenance.edit.mockResolvedValueOnce({ status: 422, body: { error: { code: "x", message: "No." }, view: {} } });
    expect((await preview("{}")).status).toBe(422);
    provenance.edit.mockResolvedValueOnce(null);
    expect((await preview("null")).status).toBe(503); // no answer, which the editor doesn't take for a refusal
    expect((await preview("no")).status).toBe(400);
    expect((await preview("{}", { "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await ask("/credit/preview")).status).toBe(404);
  });

  it("saves the change as a new version, with the same text", async () => {
    const saved = await save(JSON.stringify(FIELDS));
    expect([saved.status, saved.headers.get("location")]).toEqual([303, "/pieces/tides"]);
    expect(now()).toMatchObject({ number: 2, source: "# Tides\n", credit: WITH_ANA, saved_by: "Ana", saver_kind: "person" });
    expect(provenance.edit.mock.calls).toEqual([[CLAUDE, FIELDS, "Ana"]]);
  });

  it("saves nothing that wasn't changed", async () => {
    expect((await save(null)).text).toContain("Nothing has changed");
    expect(provenance.edit).not.toHaveBeenCalled();
    provenance.edit.mockResolvedValueOnce({ status: 200, body: { provenance: {}, changed: false, view: {} } });
    expect((await save("{}")).text).toContain("Nothing has changed");
    expect(now().number).toBe(1);
  });

  it("saves over a newer text, but not over another credit", async () => {
    put({ source: "# Tides 2\n" });
    expect((await save(JSON.stringify(FIELDS))).status).toBe(303);
    expect(now()).toMatchObject({ number: 3, source: "# Tides 2\n", credit: WITH_ANA });
    provenance.edit.mockClear();
    for (const seen of [first, "9-x", ""]) {
      const got = await save(JSON.stringify(FIELDS), seen);
      expect([got.status, got.text.includes("Someone changed it after you opened this page"), got.text.includes(JSON.stringify(WITH_ANA))]).toEqual([409, true, true]);
    }
    expect(provenance.edit).not.toHaveBeenCalled();
  });

  it("keeps what someone else saves while provenance-mcp is asked", async () => {
    const meanwhile = (request: object) =>
      provenance.edit.mockImplementationOnce(async () => (put(request), { status: 200, body: { provenance: WITH_ANA, changed: true, view: {} } }));
    meanwhile({ source: "# Tides 2\n", stage: "draft" });
    expect((await save(JSON.stringify(FIELDS))).status).toBe(303);
    expect(now()).toMatchObject({ number: 3, source: "# Tides 2\n", stage: "draft", credit: WITH_ANA });

    const other = { contributors: ["Bo"] };
    meanwhile({ credit: other });
    const got = await save(JSON.stringify(FIELDS), now().version);
    expect([got.status, got.text.includes("Someone changed it after you opened this page")]).toEqual([409, true]);
    expect(now()).toMatchObject({ number: 4, credit: other });
  });

  it("says why when a change isn't saved", async () => {
    const answers: [Awaited<ReturnType<Provenance["edit"]>>, number, string][] = [
      [{ status: 422, body: { error: { message: "This would remove <every> contributor." }, view: {} } }, 422, "This would remove <every> contributor."],
      [null, 502, "provenance-mcp can't be reached right now"],
      [{ status: 200, body: { provenance: { contributors: [] }, changed: true, view: {} } }, 400, "needs a list of contributors"],
    ];
    for (const [answer, status, reason] of answers) {
      provenance.edit.mockResolvedValueOnce(answer);
      const got = await save(JSON.stringify(FIELDS));
      expect([got.status, got.text.includes("The credit isn't saved."), got.text.includes(reason)], reason).toEqual([status, true, true]);
    }
    expect((await save("{")).status).toBe(400);
    expect(now().number).toBe(1);
  });

  it("is for people, from this site's own form", async () => {
    expect((await save(JSON.stringify(FIELDS), first, "cross-site")).status).toBe(403);
    caller = { kind: "agent", for: "Ana", client: "claude.ai" };
    for (const got of [await save(JSON.stringify(FIELDS)), await preview("{}"), await ask(PAGE), await ask("/elements/provenance-editor.js")]) expect(got.status).toBe(403);
    expect(provenance.edit).not.toHaveBeenCalled();
    expect(now().number).toBe(1);
  });

  it("still shows the credit on a site without provenance-mcp", async () => {
    await start(null);
    const shown = (await ask(PAGE)).text;
    for (const part of ["Claude (generative)", "The editor hasn't loaded."]) expect(shown).toContain(part);
    expect((await ask("/elements/provenance-editor.js")).status).toBe(502);
    expect((await preview("{}")).status).toBe(503);
    expect((await save(JSON.stringify(FIELDS))).status).toBe(502);
  });
});

it("asks provenance-mcp in the form that credits are kept in, and believes only an answer of its kind", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const asked: unknown[] = [];
  let reply: [number, string] | null = [200, JSON.stringify({ provenance: WITH_ANA, changed: true, view: {} })];
  const real = provenanceAt(
    await listen(
      http.createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        asked.push([req.method, req.url, body && JSON.parse(body)]);
        if (reply) res.writeHead(reply[0]).end(reply[1]);
      }),
    ),
    300,
  )!;
  expect(await real.edit(CLAUDE, FIELDS, "Ana")).toEqual({ status: 200, body: { provenance: WITH_ANA, changed: true, view: {} } });
  expect(asked).toEqual([["POST", "/api/edit", { provenance: CLAUDE, fields: FIELDS, options: { mixedDefault: "aiPrimary", modelForm: "label", storeKind: true, authorName: "Ana" } }]]);
  reply = [422, '{"error":{"message":"No."},"view":{}}'];
  expect((await real.edit(null, {}, "Ana"))?.status).toBe(422);
  for (const odd of [[500, "{}"], [400, '{"error":"x"}'], [200, "no"], [200, "null"], [200, '{"view":{}}'], [422, '{"view":{}}'], null] as typeof reply[]) {
    reply = odd;
    expect(await real.edit(null, {}, "Ana"), String(odd)).toBeNull();
  }
  reply = [200, "export {};"];
  expect(await real.element()).toBe("export {};");
  reply = [404, "x"];
  expect(await real.element()).toBeNull();
});
