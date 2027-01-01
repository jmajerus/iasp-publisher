import { text } from "node:stream/consumers";
import { openDb } from "./db.js";
import { iaspAt } from "./iasp.js";
import { type Imported, importPieces, PIECES_FILE } from "./importing.js";
import { readSettings } from "./settings.js";

/** Copies the pieces in a file, read from the standard input, into this instance. tools/import.mjs runs it there. */

const DID: Record<Imported["outcome"], string> = { new: "new", updated: "brought up to date", same: "there already", "changed here": "left alone, as someone has worked on it here" };

function readPieces(json: string) {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("The file isn't JSON.");
  }
  const read = PIECES_FILE.safeParse(value);
  if (read.success) return read.data;
  const { path, message } = read.error.issues[0];
  throw new Error(`The file can't be used. ${path.join(".") || "It"}: ${message}`);
}

const apply = process.argv.includes("--apply");
try {
  const settings = readSettings(process.env);
  const file = readPieces(await text(process.stdin));
  const db = openDb(settings.database);
  try {
    const { pieces, problems } = await importPieces(db, settings, iaspAt(settings.iaspMcp), file, apply);
    for (const { name, outcome, state, url, notes } of pieces) console.log([`${name}: ${DID[outcome]}; ${state}${url ? `, published at ${url}` : ""}`, ...notes].join("\n  "));
    if (problems.length) {
      console.error(`\nNothing was copied:\n${problems.map((p) => `- ${p}`).join("\n")}`);
      process.exitCode = 1;
    } else console.log(apply ? `\nCopied to ${settings.site}.` : "\nNothing was copied yet. Run it again with --apply to copy them.");
  } finally {
    db.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
