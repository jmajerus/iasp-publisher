import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyChanges } from "../src/changes.js";
import { MIGRATIONS, openDb, SCHEMA_VERSION, schemaVersion } from "../src/db.js";
import { currentVersion, type Details, getVersion, listVersions, type SaveRequest, SaveError, savePiece } from "../src/pieces.js";
import { startSavers } from "./savers.js";

let folder: string;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "iasp-publisher-"));
});
afterAll(() => rmSync(folder, { recursive: true }));

const ana = { name: "ana", kind: "person" } as const;
const agent = { name: "claude", kind: "agent" } as const;
const saved = (result: ReturnType<typeof savePiece>) => {
  if (result.result !== "saved") throw new Error(result.result);
  return result.version;
};

describe("savePiece", () => {
  it("records who saved, what they are, when, and from which version", () => {
    const db = openDb(":memory:");
    const first = saved(savePiece(db, "tides", { base_version: null, source: "One." }, ana));
    const second = saved(savePiece(db, "tides", { base_version: first, changes: [{ old_text: "One", new_text: "Two" }] }, agent));
    expect(listVersions(db, "tides")).toEqual([
      { version: first, number: 1, base: null, saved_by: "ana", saver_kind: "person", saved_at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) },
      { version: second, number: 2, base: first, saved_by: "claude", saver_kind: "agent", saved_at: expect.any(String) },
    ]);
    expect(currentVersion(db, "tides")).toMatchObject({ version: second, source: "Two." });
    expect(getVersion(db, "tides", first)!.source).toBe("One.");
  });

  it("keeps pieces apart", () => {
    const db = openDb(":memory:");
    const tides = saved(savePiece(db, "tides", { base_version: null, source: "Tides." }, ana));
    saved(savePiece(db, "winds", { base_version: null, source: "Winds." }, ana));
    expect(savePiece(db, "winds", { base_version: tides, source: "x" }, ana)).toMatchObject({ result: "stale", current: { source: "Winds." } });
    expect(savePiece(db, "rain", { base_version: tides, source: "x" }, ana)).toEqual({ result: "stale", current: null });
    expect(currentVersion(db, "rain")).toBeNull();
    expect(getVersion(db, "winds", tides)).toBeNull();
  });

  it("doesn't take a version lost with a restored backup for the one that replaced it", () => {
    const db = openDb(":memory:");
    const other = openDb(":memory:");
    const lost = saved(savePiece(db, "tides", { base_version: null, source: "Lost." }, ana));
    saved(savePiece(other, "tides", { base_version: null, source: "Kept." }, ana));
    expect(savePiece(other, "tides", { base_version: lost, source: "From the lost one." }, ana).result).toBe("stale");
  });

  it("says what is wrong with each change", () => {
    const db = openDb(":memory:");
    const base_version = saved(savePiece(db, "tides", { base_version: null, source: "the cat and the dog" }, ana));
    const changes = ["the", "cat and", "bird", "", "and the dog"].map((old_text) => ({ old_text, new_text: "x" }));
    expect(savePiece(db, "tides", { base_version, changes }, agent)).toEqual({
      result: "bad-changes",
      problems: [{ index: 0, problem: "repeated" }, { index: 2, problem: "missing" }, { index: 3, problem: "empty" }, { index: 4, problem: "overlaps" }],
    });
  });

  it("refuses what can't be a save, and stores nothing", () => {
    const db = openDb(":memory:");
    for (const name of ["", "Tides", "a b", "-a", "a--b", "../a", "a".repeat(101)]) {
      expect(() => savePiece(db, name, { base_version: null, source: "x" }, ana), name).toThrow(SaveError);
    }
    expect(() => savePiece(db, "a", { base_version: null }, ana)).toThrow(SaveError);
    expect(() => savePiece(db, "a", { base_version: null, changes: [] }, ana)).toThrow(SaveError);
    expect(() => savePiece(db, "a", { base_version: null, source: "x", changes: [] }, ana)).toThrow(SaveError);
    expect(() => savePiece(db, "a", { base_version: null, source: "half \ud834 pair" }, ana)).toThrow(SaveError);
    expect(() => savePiece(db, "a", { base_version: null, source: "x" }, { ...ana, name: "" })).toThrow(SaveError);
    expect(db.prepare("SELECT count(*) AS n FROM pieces").get()).toEqual({ n: 0 });
  });

  it("loses no save when eight connections keep saving at once", async () => {
    const path = join(folder, "busy.db");
    const db = openDb(path);
    let base = saved(savePiece(db, "tides", { base_version: null, source: "0" }, ana));
    const savers = await startSavers(path, 8);
    for (let round = 1; round <= 25; round++) {
      const results = await savers.saveAtOnce("tides", Array.from({ length: 8 }, (_, i) => ({ request: { base_version: base, source: `${round}.${i}` }, saver: ana })));
      const winners = results.filter((r) => r.result === "saved");
      expect(winners).toHaveLength(1);
      expect(results.filter((r) => r.result === "stale")).toHaveLength(7);
      base = winners[0].version;
    }
    await savers.close();
    expect(listVersions(db, "tides").map((v) => v.number)).toEqual(Array.from({ length: 26 }, (_, i) => i + 1));
    db.close();
  });
});

describe("a version's details", () => {
  const TARGETS = ["catalogue", "puzzle"];
  const all: Details = {
    for: { kind: "catalogue", id: "tides" },
    stage: "final",
    csl: "chicago-author-date",
    bibtex_content: "@book{a,\r\n title={Å}}\n",
    credit: { collaboration: "humanPrimary", contributors: ["Ana", { name: "Claude", kind: "generative" }], reviewedBy: "Ben", other: [1] },
  };
  const none: Details = { for: null, stage: null, csl: null, bibtex_content: null, credit: null };
  const save = (db: ReturnType<typeof openDb>, piece: string, request: SaveRequest, saver: typeof ana | typeof agent = ana) => savePiece(db, piece, request, saver, TARGETS);

  it("are kept with each version, and stay until they are changed or taken out", () => {
    const db = openDb(":memory:");
    const first = saved(save(db, "tides", { base_version: null, source: "One.", ...all }));
    expect(getVersion(db, "tides", first)).toMatchObject({ source: "One.", ...all });
    const second = saved(save(db, "tides", { base_version: first, source: "Two." }, agent));
    expect(currentVersion(db, "tides")).toMatchObject({ source: "Two.", ...all });
    saved(save(db, "tides", { base_version: second, ...none }));
    expect(currentVersion(db, "tides")).toMatchObject({ source: "Two.", ...none });
    expect(getVersion(db, "tides", first)).toMatchObject(all);
  });

  it("make a new version when any of them changes, and none when none does", () => {
    const db = openDb(":memory:");
    let base_version = saved(save(db, "tides", { base_version: null, source: "One.", ...all }));
    expect(save(db, "tides", { base_version, ...all })).toEqual({ result: "unchanged", version: base_version });
    const others: Details = { for: { kind: "puzzle", id: "tides" }, stage: "draft", csl: "apa", bibtex_content: "@book{b}", credit: { contributors: ["Ana"] } };
    for (const key of Object.keys(others) as (keyof Details)[]) {
      base_version = saved(save(db, "tides", { base_version, [key]: others[key] }));
      expect(currentVersion(db, "tides")![key]).toEqual(others[key]);
    }
    expect(listVersions(db, "tides")).toHaveLength(6);
  });

  it("are in a version's name, so that two with one source aren't taken for each other", () => {
    const name = (request: Partial<Details>) => saved(save(openDb(":memory:"), "tides", { base_version: null, source: "One.", ...request }));
    expect(new Set([name({}), name({ csl: "apa" }), name({ stage: "draft" }), name({ credit: { contributors: ["Ana"] } })]).size).toBe(4);
    expect(name(all)).toBe(name(all));
  });

  it("give a stale save what it has to start from", () => {
    const db = openDb(":memory:");
    const first = saved(save(db, "tides", { base_version: null, source: "One." }));
    const second = saved(save(db, "tides", { base_version: first, ...all }));
    expect(save(db, "tides", { base_version: first, csl: "apa" })).toEqual({ result: "stale", current: { version: second, source: "One.", ...all } });
  });

  it("let one piece at a time be for a target", () => {
    const db = openDb(":memory:");
    const tides = saved(save(db, "tides", { base_version: null, source: "One.", for: all.for }));
    const winds = saved(save(db, "winds", { base_version: null, source: "One." }));
    expect(() => save(db, "winds", { base_version: winds, for: all.for })).toThrow("'tides' is already the piece for the catalogue 'tides'");
    saved(save(db, "tides", { base_version: tides, for: null }));
    saved(save(db, "winds", { base_version: winds, for: all.for }));
  });

  it("let no agent change who is credited", () => {
    const db = openDb(":memory:");
    const base_version = saved(save(db, "tides", { base_version: null, source: "One.", ...all }));
    for (const credit of [{ contributors: ["Claude"] }, null]) expect(() => save(db, "tides", { base_version, credit }, agent)).toThrow("Only a person");
  });

  it("are refused when no piece can have them", () => {
    const db = openDb(":memory:");
    const bad = [
      { for: { kind: "lesson", id: "a" } }, { for: { kind: "catalogue", id: "../a" } }, { stage: "other" }, { csl: "" }, { csl: "../a.csl" }, { csl: "/etc/x" }, { bibtex_content: " " },
      { bibtex_content: "x".repeat(200_001) }, { bibtex_content: "\ud834" }, { credit: {} }, { credit: { contributors: [] } }, { credit: { contributors: [" "] } }, { credit: { contributors: [{ model: "x" }] } },
      { credit: { contributors: ["x".repeat(50_000)] } },
    ] as Partial<Details>[];
    for (const details of bad) expect(() => save(db, "tides", { base_version: null, source: "x", ...details }), JSON.stringify(details).slice(0, 80)).toThrow(SaveError);
    expect(() => save(db, "tides", { base_version: null, ...all })).toThrow("needs its source");
    expect(currentVersion(db, "tides")).toBeNull();
  });
});

describe("applyChanges", () => {
  it("puts text in as it is, and lets changes touch", () => {
    expect(applyChanges("abc", [{ old_text: "b", new_text: "$&$1" }, { old_text: "a", new_text: "" }])).toEqual({ source: "$&$1c" });
    expect(applyChanges("aaa", [{ old_text: "aa", new_text: "b" }])).toEqual({ problems: [{ index: 0, problem: "repeated" }] });
  });
});

describe("the database", () => {
  it("lets no version be changed or deleted", () => {
    const db = openDb(":memory:");
    savePiece(db, "tides", { base_version: null, source: "One." }, ana);
    expect(() => db.exec("UPDATE versions SET source = 'x'")).toThrow("never changes");
    expect(() => db.exec("DELETE FROM versions")).toThrow("never deleted");
    expect(() => db.exec("INSERT OR REPLACE INTO versions (piece, number, version, base, source, saved_by, saver_kind, saved_at) SELECT piece, number, version, base, 'x', saved_by, saver_kind, saved_at FROM versions")).toThrow("never replaced");
    expect(currentVersion(db, "tides")!.source).toBe("One.");
  });

  it("opens again with everything in it", () => {
    const path = join(folder, "deep", "again.db");
    const first = openDb(path);
    savePiece(first, "tides", { base_version: null, source: "One." }, ana);
    first.close();
    const again = openDb(path);
    expect(schemaVersion(again)).toBe(SCHEMA_VERSION);
    expect(currentVersion(again, "tides")!.source).toBe("One.");
    again.close();
  });

  it("keeps what a database from the first release has", () => {
    const path = join(folder, "first.db");
    const old = new Database(path);
    old.exec(MIGRATIONS[0]);
    old.exec("INSERT INTO pieces VALUES ('tides', '2026-12-31'); INSERT INTO versions VALUES ('tides', 1, '1-abc', NULL, 'One.', 'ana', 'person', '2026-12-31')");
    old.pragma("user_version = 1");
    old.close();
    const db = openDb(path);
    expect(currentVersion(db, "tides")).toEqual({
      version: "1-abc", number: 1, base: null, source: "One.", saved_by: "ana", saver_kind: "person", saved_at: "2026-12-31",
      for: null, stage: null, csl: null, bibtex_content: null, credit: null,
    });
    expect(savePiece(db, "tides", { base_version: "1-abc", source: "One." }, ana).result).toBe("unchanged");
    expect(savePiece(db, "tides", { base_version: "1-abc", source: "Two." }, ana).result).toBe("saved");
    expect(() => db.exec("UPDATE versions SET credit = NULL")).toThrow("never changes");
    db.close();
  });

  it("isn't opened by a release older than it", () => {
    const path = join(folder, "newer.db");
    const newer = new Database(path);
    newer.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    newer.close();
    expect(() => openDb(path)).toThrow("Run the release that made it");
  });
});
