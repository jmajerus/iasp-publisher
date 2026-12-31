import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backUp } from "../src/backup.js";
import { openDb, openExisting, schemaVersion } from "../src/db.js";
import { currentVersion, listVersions, savePiece } from "../src/pieces.js";

let folder: string;
let path: string;
let backups: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "iasp-publisher-"));
  path = join(folder, "live.db");
  backups = join(folder, "backups");
});
afterEach(() => rmSync(folder, { recursive: true }));

const ana = { name: "ana", kind: "person" } as const;

describe("backUp", () => {
  it("copies everything saved, into one file, while the app has the database open", async () => {
    const live = openDb(path);
    savePiece(live, "tides", { base_version: null, source: "One.\r\n" }, ana);
    const file = await backUp(path, backups, { today: new Date("2027-01-02T03:50:00Z") });
    expect(file).toBe(join(backups, "nightly-2027-01-02.db"));
    expect(readdirSync(backups)).toEqual(["nightly-2027-01-02.db"]);
    const base_version = currentVersion(live, "tides")!.version;
    expect(savePiece(live, "tides", { base_version, source: "Two." }, ana).result).toBe("saved");
    live.close();

    // Restored, it is a working database as it was then.
    const restored = openDb(file);
    expect(listVersions(restored, "tides")).toHaveLength(1);
    expect(currentVersion(restored, "tides")!.source).toBe("One.\r\n");
    expect(savePiece(restored, "tides", { base_version, source: "Three." }, ana).result).toBe("saved");
    restored.close();
  });

  it("keeps the latest of each kind, and touches nothing else in the folder", async () => {
    openDb(path).close();
    await backUp(path, backups, { name: "before-20270101-000000" });
    writeFileSync(join(backups, "notes.db"), "mine");
    for (const day of [1, 2, 3, 4]) await backUp(path, backups, { keep: 2, today: new Date(Date.UTC(2027, 0, day)) });
    expect(readdirSync(backups).sort()).toEqual(["before-20270101-000000.db", "nightly-2027-01-03.db", "nightly-2027-01-04.db", "notes.db"]);
    await expect(backUp(path, backups, { name: "../x" })).rejects.toThrow("can't name a backup");
    await expect(backUp(path, backups, { keep: 0 })).rejects.toThrow("at least one");
  });

  it("never removes the backup it has just made, whatever its name sorts as", async () => {
    openDb(path).close();
    for (const name of ["before-2027a", "before-2027b", "before-2019"]) await backUp(path, backups, { name, keep: 2 });
    expect(readdirSync(backups)).toContain("before-2019.db");
  });

  it("copies an older schema as it is", async () => {
    const old = new Database(path);
    old.exec("CREATE TABLE t (x)");
    old.close();
    const copy = openExisting(await backUp(path, backups));
    expect(schemaVersion(copy)).toBe(0);
    copy.close();
  });

  it("refuses a damaged database, and leaves the last good backup in place", async () => {
    const live = openDb(path);
    for (let i = 0; i < 40; i++) savePiece(live, `piece-${i}`, { base_version: null, source: `${i} `.repeat(3000) }, ana);
    live.close();
    const today = new Date("2027-01-02T00:00:00Z");
    const file = await backUp(path, backups, { today });
    const good = readFileSync(file);
    const bytes = readFileSync(path);
    bytes.fill(0xff, 4096 * 3, 4096 * 9);
    writeFileSync(path, bytes);
    await expect(backUp(path, backups, { today })).rejects.toThrow();
    expect(readFileSync(file).equals(good)).toBe(true);
    expect(readdirSync(backups)).toEqual(["nightly-2027-01-02.db"]);
  });

  it("lets others be made at the same time", async () => {
    const live = openDb(path);
    for (let i = 0; i < 40; i++) savePiece(live, `piece-${i}`, { base_version: null, source: `${i} `.repeat(3000) }, ana);
    const today = new Date("2027-01-02T00:00:00Z");
    const files = await Promise.all([...["before-a", "before-b", "before-c"].map((name) => backUp(path, backups, { name })), backUp(path, backups, { today }), backUp(path, backups, { today })]);
    live.close();
    expect(readdirSync(backups).sort()).toEqual(["before-a.db", "before-b.db", "before-c.db", "nightly-2027-01-02.db"]);
    for (const file of files) {
      const copy = openExisting(file);
      expect(currentVersion(copy, "piece-39")!.source).toHaveLength(9000);
      copy.close();
    }
  });

  it("clears away what a backup that was cut off left, and not one being made", async () => {
    openDb(path).close();
    await backUp(path, backups, { today: new Date("2027-01-02T00:00:00Z") });
    const long = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const left of ["nightly-2027-01-01.db.partial", "before-x.db.partial-journal", "before-x.db.0a1b2c.partial"]) {
      writeFileSync(join(backups, left), "half");
      utimesSync(join(backups, left), long, long);
    }
    writeFileSync(join(backups, "before-y.db.3d4e5f.partial"), "half");
    await backUp(path, backups, { today: new Date("2027-01-03T00:00:00Z") });
    expect(readdirSync(backups).sort()).toEqual(["before-y.db.3d4e5f.partial", "nightly-2027-01-02.db", "nightly-2027-01-03.db"]);
  });

  it("doesn't make a database where there is none", async () => {
    await expect(backUp(path, backups)).rejects.toThrow();
    expect(readdirSync(folder)).toEqual(["backups"]);
  });
});
