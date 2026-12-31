import { z } from "zod";
import type { DB } from "./db.js";
import { creditProblem, currentVersion, type Details, type Saver, savePiece, type SaveRequest, type SaveResult, sourceAfter } from "./pieces.js";

/**
 * Crediting the agent that wrote. provenance-mcp knows which AI system a client belongs to, and adds it to a piece's
 * credit. An agent has no say in it. When provenance-mcp can't be reached, the save goes on, and what is known of the
 * client waits here until it can.
 */

const text = z.string().max(500);
/** What describes the agent's client, as iasp-mcp saw it on the connection. Whatever else arrives is dropped: nothing about the user is kept. */
export const CLIENT = z.object({
  clientInfo: z.object({ name: text, title: text, version: text, model: text }).partial().optional(),
  userAgent: text.optional(),
  metaKeys: z.array(z.string().max(100)).max(50).optional(),
  meta: z.object({ "x-codex-turn-metadata": z.object({ model: text, reasoning_effort: text }).partial().optional() }).optional(),
  oauth: z.object({ redirectUri: text }).partial().optional(),
});
export type Client = z.infer<typeof CLIENT>;

type Credit = Details["credit"];
/** The credit with the client's system in it, or null when provenance-mcp can't say now. */
export type Stamp = (credit: Credit, client: Client, signal: AbortSignal) => Promise<Credit>;

/** For all the stamps of one save together: iasp-mcp waits 15 seconds for the save. */
const TIMEOUT_MS = 5_000;

/** Null when the site isn't set up to credit agents. */
export const stampsAt = (base: string | null): Stamp | null =>
  base === null
    ? null
    : async (credit, client, signal) => {
        try {
          const res = await fetch(`${base}/api/stamp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            // The form Concept Clusters keeps its essays' credits in.
            body: JSON.stringify({ app: "iasp-publisher", tool: "save_piece", creditWorthy: true, mixedDefault: "aiPrimary", modelForm: "label", storeKind: true, provenance: credit ?? {}, frame: client }),
            redirect: "error",
            signal,
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
          const answer = ((await res.json()) as { provenance?: unknown } | null)?.provenance;
          const problem = creditProblem(answer);
          if (problem) throw new Error(problem);
          return answer as Credit;
        } catch (error) {
          console.error("provenance-mcp (/api/stamp):", error);
          return null;
        }
      };

/** Concept Clusters' measure of a substantial change to a text. */
const SUBSTANTIAL = 200;

/** The characters in words that `a` has and `b` doesn't. A word that only moved counts for nothing. */
function lettersOnlyIn(a: string, b: string): number {
  const spare = new Map<string, number>();
  for (const word of b.split(/\s+/)) spare.set(word, (spare.get(word) ?? 0) + 1);
  let letters = 0;
  for (const word of a.split(/\s+/)) {
    const left = spare.get(word) ?? 0;
    if (left) spare.set(word, left - 1);
    else letters += word.length;
  }
  return letters;
}

/** Whether a change makes its author one of the piece's. Starting a piece does, and correcting a word doesn't. */
export const earnsCredit = (before: string | null, after: string): boolean => before === null || Math.max(lettersOnlyIn(after, before), lettersOnlyIn(before, after)) >= SUBSTANTIAL;

export interface Waiting {
  id: number;
  version: string;
  saved_by: string;
  client: Client;
}
/** The agents that a piece's credit doesn't name yet, the earliest first. */
export const waitingCredits = (db: DB, piece: string): Waiting[] =>
  (
    db.prepare("SELECT w.id, w.version, v.saved_by, w.client FROM waiting_credits w JOIN versions v ON v.piece = w.piece AND v.version = w.version WHERE w.piece = ? ORDER BY w.id").all(piece) as (Omit<Waiting, "client"> & { client: string })[]
  ).map((row) => ({ ...row, client: JSON.parse(row.client) as Client }));

/** Adds each client to the credit in turn, and stops at the first that can't be added. */
async function stampAll(stamp: Stamp, credit: Credit, clients: Client[]): Promise<{ credit: Credit; done: number }> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let done = 0;
  for (const client of clients) {
    const next = await stamp(credit, client, signal);
    if (!next) break;
    credit = next;
    done++;
  }
  return { credit, done };
}

const settle = (db: DB, waiting: Waiting[]) => waiting.forEach(({ id }) => db.prepare("DELETE FROM waiting_credits WHERE id = ?").run(id));

/** What a save would come to. Nothing of it is kept. */
function tryOut(db: DB, save: () => SaveResult): SaveResult {
  let result: SaveResult | undefined;
  const undo = new Error("undo");
  try {
    db.transaction(() => {
      result = save();
      throw undo;
    }).immediate();
  } catch (error) {
    if (error !== undo) throw error;
  }
  return result!;
}

/** Saves what an agent sent, with its part in the credit when the change earns one. */
export async function saveForAgent(db: DB, stamp: Stamp | null, piece: string, request: Omit<SaveRequest, "credit">, name: string, client: Client, targets: readonly string[]): Promise<SaveResult> {
  const saver: Saver = { name, kind: "agent" };
  const current = currentVersion(db, piece);
  const after = sourceAfter(current, request);
  if (!stamp || "problems" in after || !earnsCredit(current?.source ?? null, after.source)) return savePiece(db, piece, request, saver, targets);
  // provenance-mcp keeps a record of whom it credits, so it isn't asked about a save that can't be made.
  const trial = tryOut(db, () => savePiece(db, piece, request, saver, targets));
  if (trial.result !== "saved") return trial;

  const waiting = waitingCredits(db, piece);
  const { credit, done } = await stampAll(stamp, current?.credit ?? null, [...waiting.map((w) => w.client), client]);
  // A save by someone else meanwhile makes this one stale, so the credit is always of the version it was made from.
  return db
    .transaction(() => {
      const result = savePiece(db, piece, request, saver, targets, credit);
      if (result.result === "saved") {
        settle(db, waiting.slice(0, done));
        // The same client can be waiting already, from an earlier save.
        if (done <= waiting.length) db.prepare("INSERT INTO waiting_credits (piece, version, client) VALUES (?, ?, ?) ON CONFLICT (piece, client) DO NOTHING").run(piece, result.version, JSON.stringify(client));
      }
      return result;
    })
    .immediate();
}

/** Puts the waiting agents into the credit, as a new version that this person makes. The answer is why not, or null. */
export async function creditWaiting(db: DB, stamp: Stamp | null, piece: string, person: string): Promise<string | null> {
  if (!stamp) return "This site isn't set up to reach provenance-mcp.";
  const waiting = waitingCredits(db, piece);
  const current = currentVersion(db, piece);
  if (!waiting.length || !current) return null;
  const { credit, done } = await stampAll(stamp, current.credit, waiting.map((w) => w.client));
  if (done < waiting.length) return "provenance-mcp can't be reached right now.";
  return db
    .transaction(() => {
      const { result } = savePiece(db, piece, { base_version: current.version, credit }, { name: person, kind: "person" });
      if (result === "stale") return "A newer version was saved meanwhile. Try again.";
      settle(db, waiting);
      return null;
    })
    .immediate();
}
