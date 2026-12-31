import type { Client } from "./crediting.js";
import { creditProblem, type Details } from "./pieces.js";

/**
 * provenance-mcp, which has the rules for who is credited and how. It stores nothing of a piece and may be down: a
 * piece can be read, saved and reviewed without it.
 */

type Credit = Details["credit"];

/** What `<provenance-editor>` gets for an edit. `credit` is there when the edit is allowed. */
export interface Edited {
  /** 200, or 422 for an edit that the rules refuse. */
  status: number;
  /** The answer as the element takes it. */
  body: Record<string, unknown>;
}

export interface Provenance {
  /** The credit with the client's system in it, or null when there is no answer to use. */
  stamp(credit: Credit, client: Client, signal: AbortSignal): Promise<Credit>;
  /** The credit with a person's changes, for `person`, the name of who is signed in. Null when there is no answer to use. */
  edit(credit: unknown, fields: unknown, person: string): Promise<Edited | null>;
  /** The script that defines `<provenance-editor>`. No copy is kept here, so it always fits the answers. */
  element(): Promise<string | null>;
}

export const PROVENANCE_ELEMENT_PATH = "/elements/provenance-editor.js";
const TIMEOUT_MS = 5_000;

/** The form Concept Clusters keeps its essays' credits in. Both ways to change a credit have to keep to one. */
const FORM = { mixedDefault: "aiPrimary", modelForm: "label", storeKind: true };

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Null when the site isn't set up to reach it. */
export function provenanceAt(base: string | null, timeoutMs = TIMEOUT_MS): Provenance | null {
  if (base === null) return null;
  const ask = async <T>(path: string, body: object | null, signal: AbortSignal, read: (res: Response) => Promise<T>): Promise<T | null> => {
    try {
      const res = await fetch(base + path, { ...(body && { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), redirect: "error", signal });
      return await read(res);
    } catch (error) {
      console.error(`provenance-mcp (${path}):`, error);
      return null;
    }
  };
  const failed = async (res: Response) => new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return {
    stamp: (credit, client, signal) =>
      ask("/api/stamp", { app: "iasp-publisher", tool: "save_piece", creditWorthy: true, ...FORM, provenance: credit ?? {}, frame: client }, signal, async (res) => {
        if (!res.ok) throw await failed(res);
        const answer = ((await res.json()) as { provenance?: unknown } | null)?.provenance;
        const problem = creditProblem(answer);
        if (problem) throw new Error(problem);
        return answer as Credit;
      }),
    // Its byline is the one iasp-mcp prints, so the options that would word it otherwise are left out.
    edit: (credit, fields, person) =>
      ask("/api/edit", { provenance: credit, fields, options: { ...FORM, authorName: person } }, AbortSignal.timeout(timeoutMs), async (res) => {
        if (!res.ok && res.status !== 422) throw await failed(res);
        const body: unknown = await res.json();
        if (!isObject(body) || !isObject(body.view) || !(res.ok ? isObject(body.provenance) : isObject(body.error))) throw new Error("The answer isn't what this release knows.");
        return { status: res.status, body };
      }),
    element: () =>
      ask(PROVENANCE_ELEMENT_PATH, null, AbortSignal.timeout(timeoutMs), async (res) => {
        if (!res.ok) throw await failed(res);
        return res.text();
      }),
  };
}
