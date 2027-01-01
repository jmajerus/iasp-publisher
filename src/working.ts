import { randomBytes } from "node:crypto";
import type http from "node:http";
import { BadRequest, readBody } from "./body.js";
import type { DB } from "./db.js";
import { currentVersion, getVersion, sourceProblem } from "./pieces.js";

/**
 * Text that a person is writing in an editor on their own computer, such as Typora. Each save there replaces it here. It
 * isn't a version: the person makes one from it on the editing page. There is one at most for a piece.
 *
 * tools/iasp-edit.mjs on that computer carries the text. It knows nothing but the text's address, which has a random id:
 * who has the address can read and replace this text, and do nothing else.
 */
export interface WorkingText {
  id: string;
  /** The piece's name, or the one a new piece will have. */
  piece: string;
  /** The version it was made from; null when there was no piece yet. */
  base_version: string | null;
  source: string;
  /** Goes up with each change. */
  revision: number;
  changed_at: string;
}

export const WORKING_API = "/api/working/";
/** JSON may need six characters for one. */
const MAX_BODY = 8 * 1024 * 1024;
/** tools/iasp-edit.mjs asks every 5 seconds. */
const LINKED_MS = 15_000;

/** With one kind of line break, for comparing texts that a browser or an editor has had. */
export const plain = (text: string) => text.replace(/\r\n?/g, "\n");

/** When the helper last asked about each text. A restart forgets it, until the helper asks again. */
const lastAsked = new Map<string, number>();
const isLinked = (id: string) => Date.now() - (lastAsked.get(id) ?? 0) < LINKED_MS;

const COLUMNS = "id, piece, base_version, source, revision, changed_at";
const byId = (db: DB, id: string) => db.prepare(`SELECT ${COLUMNS} FROM working_texts WHERE id = ?`).get(id) as WorkingText | undefined;
const isUnsaved = (db: DB, w: WorkingText) => plain(w.source) !== plain((w.base_version && getVersion(db, w.piece, w.base_version)?.source) || "");

/** The text that the editing page should go on with. One that has nothing new in it counts only while its editor is open, and the piece hasn't moved on. */
export function workingOn(db: DB, piece: string): WorkingText | null {
  const w = db.prepare(`SELECT ${COLUMNS} FROM working_texts WHERE piece = ?`).get(piece) as WorkingText | undefined;
  return w && (isUnsaved(db, w) || (isLinked(w.id) && w.base_version === (currentVersion(db, piece)?.version ?? null))) ? w : null;
}

/** Texts with something in them that no version has, the latest changed first. */
export const unsavedTexts = (db: DB): WorkingText[] => (db.prepare(`SELECT ${COLUMNS} FROM working_texts ORDER BY changed_at DESC`).all() as WorkingText[]).filter((w) => isUnsaved(db, w));

/** Returns the new text's id, or null when there is one for the piece already whose text would be lost. */
export function startWorking(db: DB, piece: string, base_version: string | null, source: string): string | null {
  const id = randomBytes(24).toString("base64url");
  return db
    .transaction(() => {
      const other = db.prepare(`SELECT ${COLUMNS} FROM working_texts WHERE piece = ?`).get(piece) as WorkingText | undefined;
      if (other && isUnsaved(db, other)) return null;
      db.prepare("DELETE FROM working_texts WHERE piece = ?").run(piece);
      if (other) lastAsked.delete(other.id);
      db.prepare("INSERT INTO working_texts (id, piece, base_version, source, revision, changed_at) VALUES (?, ?, ?, ?, 1, ?)").run(id, piece, base_version, source, new Date().toISOString());
      return id;
    })
    .immediate();
}

/** A version was saved from it. What the person wrote since stays, as a change to that version. */
export const savedFrom = (db: DB, id: string, piece: string, version: string) => void db.prepare("UPDATE working_texts SET base_version = ? WHERE id = ? AND piece = ?").run(version, id, piece);

/** `/api/working/<id>`, which the helper and the editing page's script both ask. The id in it is what lets them. */
export async function answerWorking(db: DB, req: http.IncomingMessage, url: URL): Promise<{ status: number; body: object }> {
  const id = url.pathname.slice(WORKING_API.length);
  const gone = { status: 404, body: { error: "This text isn't being edited any more." } };
  const w = byId(db, id);
  if (!w) return gone;
  const answer = (status: number, now: WorkingText) => {
    const { source, piece, revision, changed_at } = now;
    return { status, body: { piece, revision, changed_at, linked: isLinked(id), unsaved: isUnsaved(db, now), ...(url.searchParams.get("since") !== String(revision) && { source }) } };
  };
  if (url.searchParams.has("helper")) lastAsked.set(id, Date.now());

  if (req.method === "GET") return answer(200, w);
  if (req.method === "DELETE") {
    db.prepare("DELETE FROM working_texts WHERE id = ?").run(id);
    lastAsked.delete(id);
    return { status: 200, body: {} };
  }
  if (req.method !== "PUT") return { status: 405, body: { error: "Use GET, PUT or DELETE." } };
  let sent: { source?: unknown; revision?: unknown } | null;
  try {
    sent = JSON.parse(await readBody(req, "application/json", MAX_BODY)) as typeof sent;
  } catch (error) {
    if (error instanceof BadRequest) throw error;
    throw new BadRequest("The request isn't JSON.");
  }
  if (typeof sent?.source !== "string") throw new BadRequest("Send the source, and the revision it replaces.");
  const problem = sourceProblem(sent.source);
  if (problem) throw new BadRequest(problem);
  // Only what the sender has seen is replaced: someone may have the same text open on another computer.
  const { changes } = db.prepare("UPDATE working_texts SET source = ?, revision = revision + 1, changed_at = ? WHERE id = ? AND revision = ?").run(sent.source, new Date().toISOString(), id, sent.revision);
  const now = byId(db, id);
  return now ? answer(changes ? 200 : 409, now) : gone;
}
