import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type DB, openDb } from "../src/db.js";
import { savePiece } from "../src/pieces.js";
import { createPublicServer } from "../src/public.js";
import { chooseMain, recordPublication } from "../src/publications.js";
import { readSettings } from "../src/settings.js";

const ana = { name: "Ana", kind: "person" } as const;
const servers: http.Server[] = [];
afterAll(() => servers.forEach((s) => s.close()));
let db: DB;
let base: string;

beforeEach(async () => {
  db = openDb(":memory:");
  const server = createPublicServer(db, { title: "Ana's <essays>" });
  servers.push(server.listen(0, "127.0.0.1"));
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

const read = (text: string) => text.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
const ask = async (path = "/", init: RequestInit = {}) => {
  const res = await fetch(base + path, init);
  return { status: res.status, headers: res.headers, raw: await res.text() };
};
const listing = async () => read((await ask()).raw);
const save = (piece: string, source: string, base_version: string | null = null) => {
  const result = savePiece(db, piece, { source, base_version }, ana, []);
  if (result.result !== "saved") throw new Error(result.result);
  return result.version;
};
const publish = (piece: string, version: string, destination = "Ghost", url = `https://e.example/${piece}/`) => recordPublication(db, piece, destination, { version, url }, "Ana Example");

describe("the public page", () => {
  it("lists what readers can see, and nothing else that the app keeps", async () => {
    expect(await listing()).toContain("Nothing is published yet.");
    const tides = save("tides", "---\ntitle: Why <Tides> Turn\nsummary: The moon, & the sea.\n---\nThe text itself.\n");
    publish("tides", tides);
    save("secret-draft", "---\ntitle: A Draft\n---\n");
    publish("gone", save("gone", "# Taken Down\n"));
    recordPublication(db, "gone", "Ghost", null, "Ana Example");

    const { raw } = await ask();
    expect(raw).toContain("<h1>Ana&#39;s &#60;essays&#62;</h1>");
    const page = read(raw);
    for (const shown of ["1 piece.", '<a href="https://e.example/tides/">Why <Tides> Turn</a>', "The moon, & the sea.", "e.example"]) expect(page).toContain(shown);
    for (const kept of ["A Draft", "secret-draft", "Taken Down", "gone", "The text itself", "Ana Example", tides, "/pieces/"]) expect(page).not.toContain(kept);
  });

  it("says what the version that is public says, not a later one", async () => {
    const first = save("tides", "---\ntitle: Tides\nsummary: As published.\n---\n");
    publish("tides", first);
    save("tides", "---\ntitle: Tides, Rewritten\nsummary: Not to be seen yet.\n---\n", first);
    const page = await listing();
    expect(page).toContain(">Tides</a>");
    expect(page).toContain("As published.");
    for (const later of ["Rewritten", "Not to be seen yet"]) expect(page).not.toContain(later);
  });

  it("links the main address first, and then the others", async () => {
    const version = save("tides", "# Tides\n");
    publish("tides", version);
    publish("tides", version, "Substack", "https://ana.substack.example/p/tides");
    expect(await listing()).toContain('<a href="https://e.example/tides/">Tides</a></h2>\n<p class="quiet">e.example, and on <a href="https://ana.substack.example/p/tides">Substack</a>');
    chooseMain(db, "tides", "Substack", "Ana");
    expect(await listing()).toContain('<a href="https://ana.substack.example/p/tides">Tides</a></h2>\n<p class="quiet">ana.substack.example, and on <a href="https://e.example/tides/">Ghost</a>');
  });

  it("doesn't tell of addresses on the local network", async () => {
    const both = save("both", "# In Both\n");
    publish("both", both, "Wiki", "http://wikijs.localdomain:3000/both");
    publish("both", both);
    const hosts = ["wikijs.localdomain", "wikijs", "localhost", "wiki.localhost", "ana:hunter2@e.example", "ana@e.example", "wiki.local", "wiki.lan", "wiki.localdomain.", "192.168.1.20", "8.8.8.8", "[fe80::1]"];
    hosts.forEach((host, i) => publish(`inside-${i}`, save(`inside-${i}`, `# Inside ${i}\n`), "Wiki", `http://${host}:3000/x`));
    const page = await listing();
    expect(page).toContain('<a href="https://e.example/both/">In Both</a>');
    expect(page).toContain("1 piece.");
    for (const inside of ["Inside", "hunter2", "ana@", "Wiki", "3000", "local"]) expect(page).not.toContain(inside);
  });

  it("doesn't show the app's own name for a piece without a title", async () => {
    publish("kept-name", save("kept-name", "Only text.\n"), "Ghost", "https://e.example/p/1/");
    const page = await listing();
    expect(page).toContain('<a href="https://e.example/p/1/">Untitled</a>');
    expect(page).not.toContain("kept-name");
  });

  it("files titles as a library does", async () => {
    for (const [i, title] of ["The Zebra", "“A Moral Question”", "10 Reasons", "2 Reasons", "Another Day", "an Apple"].entries()) publish(`p${i}`, save(`p${i}`, `# ${title}\n`));
    expect([...(await listing()).matchAll(/">([^<]+)<\/a><\/h2>/g)].map((m) => m[1])).toEqual(["2 Reasons", "10 Reasons", "Another Day", "an Apple", "“A Moral Question”", "The Zebra"]);
  });

  it("is all that its port answers, whoever asks", async () => {
    for (const path of ["/health", "/sign-in", "/pieces/tides", "/api/agent/pieces", "/api/working/x", "/new", "//x", "/%2e%2e/health"]) {
      const got = await ask(path);
      expect([got.status, got.raw], path).toEqual([404, "Not found."]);
    }
    expect((await ask("/", { method: "POST" })).status).toBe(405);
    const head = await ask("/", { method: "HEAD", headers: { "cf-ray": "1" } });
    expect([head.status, head.raw]).toEqual([200, ""]);
    expect(head.headers.get("content-security-policy")).toContain("default-src 'none'");
  });

  it("says nothing of what went wrong", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    db.close();
    const got = await ask();
    expect([got.status, got.raw, logged.mock.calls.length]).toEqual([500, "The server failed to answer.", 1]);
    logged.mockRestore();
  });

  it("has its settings", () => {
    const env = { PUBLISHER_SITE: "essay", PUBLISHER_DB: ":memory:", PUBLISHER_ADMIN_KEY: "a".repeat(64), PUBLISHER_AUTHOR_NAME: "Ana" };
    expect(readSettings({ ...env, PUBLISHER_TITLE: " Essays ", PUBLISHER_PUBLIC_PORT: "8001" })).toMatchObject({ title: "Essays", publicPort: 8001 });
    for (const port of ["8000", "x", "-1", "70000"]) expect(() => readSettings({ ...env, PUBLISHER_PUBLIC_PORT: port }), port).toThrow("PUBLISHER_PUBLIC_PORT");
  });
});
