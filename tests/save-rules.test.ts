import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Change } from "../src/changes.js";
import { openDb } from "../src/db.js";
import { currentVersion, getVersion, listVersions, type SaveRequest, type SaveResult, savePiece } from "../src/pieces.js";
import { startSavers } from "./savers.js";

/**
 * iasp-mcp's save rule cases, run against this app's own storage. tests/conformance/save-rules.json is a copy: refresh
 * it with `npm run conformance:fetch`. Its format is in iasp-mcp's conformance/README.md.
 */

interface CaseSave {
  by: string;
  base: string | null;
  source?: string;
  changes?: Change[];
  claims?: Record<string, string>;
}
interface Expected {
  result: SaveResult["result"];
  version?: string;
  current?: string;
}
interface Case {
  id: string;
  rule: number;
  title: string;
  steps: ({ save: CaseSave & { expect: Expected } } | { at_once: CaseSave[]; expect: { saved: number; stale: number } })[];
  versions: { source: string; saved_by: string }[] | null;
}

const { format, cases } = JSON.parse(readFileSync(new URL("conformance/save-rules.json", import.meta.url), "utf8")) as { format: number; cases: Case[] };
const PIECE = "tides";

async function run(c: Case, path: string): Promise<void> {
  const db = openDb(path);
  try {
    const names = new Map<string, string>();
    // `claims` go in as they would from a careless caller, among the request's own fields.
    const request = ({ base, source, changes, claims }: CaseSave) =>
      ({ ...claims, base_version: base === null ? null : names.get(base)!, ...(source !== undefined ? { source } : {}), ...(changes ? { changes } : {}) }) as SaveRequest;
    const answerFor = (version: string) => ({ version, source: getVersion(db, PIECE, version)!.source });
    /** The rules ask for these two; the answer also has the details. */
    const shown = (current: { version: string; source: string } | null) => current && { version: current.version, source: current.source };

    for (const step of c.steps) {
      const before = listVersions(db, PIECE).length;
      if ("save" in step) {
        const { expect: want, by } = step.save;
        const got = savePiece(db, PIECE, request(step.save), { name: by, kind: "person" });
        expect(got.result).toBe(want.result);
        if (got.result === "saved") names.set(want.version!, got.version);
        if (got.result === "unchanged") expect(got.version).toBe(names.get(want.version!));
        if (got.result === "stale") expect(shown(got.current)).toEqual(want.current ? answerFor(names.get(want.current)!) : null);
        expect(listVersions(db, PIECE)).toHaveLength(before + (want.result === "saved" ? 1 : 0));
      } else {
        // Each from a thread and a connection of its own, let go together.
        const savers = await startSavers(path, step.at_once.length);
        const results = await savers.saveAtOnce(PIECE, step.at_once.map((s) => ({ request: request(s), saver: { name: s.by, kind: "person" as const } })));
        await savers.close();
        const saved = results.filter((r) => r.result === "saved");
        const stale = results.filter((r) => r.result === "stale");
        expect({ saved: saved.length, stale: stale.length }).toEqual(step.expect);
        expect(listVersions(db, PIECE)).toHaveLength(before + 1);
        const winner = answerFor(saved[0].version);
        expect(currentVersion(db, PIECE)!.version).toBe(winner.version);
        for (const r of stale) expect(shown(r.current)).toEqual(winner);
      }
    }
  } finally {
    db.close();
  }
  if (!c.versions) return;
  // Read again from the file, by a connection that saved nothing.
  const again = openDb(path);
  const kept = listVersions(again, PIECE).map(({ version, saved_by }) => ({ source: getVersion(again, PIECE, version)!.source, saved_by }));
  again.close();
  expect(kept).toEqual(c.versions);
}

describe("save rule cases", () => {
  it("are in the format this runner knows, and cover every rule", () => {
    expect(format).toBe(1);
    expect([...new Set(cases.map((c) => c.rule))].sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  for (const c of cases) {
    it(`rule ${c.rule}, ${c.id}: ${c.title}`, async () => {
      const folder = mkdtempSync(join(tmpdir(), "iasp-publisher-"));
      try {
        await run(c, join(folder, "test.db"));
      } finally {
        rmSync(folder, { recursive: true });
      }
    });
  }
});
