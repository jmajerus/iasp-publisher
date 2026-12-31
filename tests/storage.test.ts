import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyChanges } from "../src/changes.js";
import { openDb, SCHEMA_VERSION, schemaVersion } from "../src/db.js";
import { currentVersion, getVersion, listVersions, SaveError, savePiece } from "../src/pieces.js";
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
    expect(() => db.exec("INSERT OR REPLACE INTO versions SELECT piece, number, version, base, 'x', saved_by, saver_kind, saved_at FROM versions")).toThrow("never replaced");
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

  it("isn't opened by a release older than it", () => {
    const path = join(folder, "newer.db");
    const newer = new Database(path);
    newer.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    newer.close();
    expect(() => openDb(path)).toThrow("Run the release that made it");
  });
});
