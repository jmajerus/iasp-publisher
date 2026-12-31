import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it("clears away what a backup that was cut off left", async () => {
    openDb(path).close();
    await backUp(path, backups, { today: new Date("2027-01-02T00:00:00Z") });
    for (const left of ["nightly-2027-01-01.db.partial", "before-x.db.partial-journal"]) writeFileSync(join(backups, left), "half");
    await backUp(path, backups, { today: new Date("2027-01-03T00:00:00Z") });
    expect(readdirSync(backups).sort()).toEqual(["nightly-2027-01-02.db", "nightly-2027-01-03.db"]);
  });

  it("doesn't make a database where there is none", async () => {
    await expect(backUp(path, backups)).rejects.toThrow();
    expect(readdirSync(folder)).toEqual(["backups"]);
  });
});
