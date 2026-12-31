/**
 * iasp-mcp's endpoints for editors (its docs/editor-api.md). It stores nothing and may be down, so every answer here
 * can be a problem to show in place of the result: the pieces themselves stay readable without it.
 */

export interface Issue {
  severity: string;
  code: string;
  line?: number | null;
  message: string;
  suggestion?: string | null;
}
export interface Preview {
  html: string;
  issues: Issue[];
  warnings: string[];
}
export type Outcome<T> = { answer: T } | { problem: string };

export interface Iasp {
  preview(source: string, stage: string | null): Promise<Outcome<Preview>>;
  /** What `<iasp-changes>` shows, passed on as it is. */
  compare(before: string, after: string, stage: string | null): Promise<Outcome<{ changes: unknown[] }>>;
  /** The script that defines `<iasp-changes>`. No copy is kept here, so it always fits the answers. */
  element(): Promise<Outcome<string>>;
}

export const ELEMENT_PATH = "/elements/iasp-editor.js";
/** Longer than iasp-mcp's own limit, so that its reason arrives. */
const TIMEOUT_MS = 35_000;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function iaspAt(base: string | null, timeoutMs = TIMEOUT_MS): Iasp {
  const ask = async (path: string, body?: object): Promise<Outcome<string>> => {
    if (!base) return { problem: "This site isn't set up to reach iasp-mcp." };
    try {
      const res = await fetch(base + path, {
        ...(body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (res.ok) return { answer: text };
      console.error(`iasp-mcp answered ${res.status} for ${path}: ${text.slice(0, 500)}`);
      let reason: unknown;
      try {
        reason = (JSON.parse(text) as { error?: unknown } | null)?.error;
      } catch {
        // Not from iasp-mcp itself.
      }
      return { problem: typeof reason === "string" ? `iasp-mcp answered: ${reason}` : "iasp-mcp failed to answer." };
    } catch (error) {
      console.error(`iasp-mcp (${path}):`, error);
      return { problem: "iasp-mcp can't be reached right now." };
    }
  };
  const askJson = async <T>(path: string, body: object, fits: (value: Record<string, unknown>) => boolean): Promise<Outcome<T>> => {
    const got = await ask(path, body);
    if ("problem" in got) return got;
    try {
      const answer: unknown = JSON.parse(got.answer);
      if (isObject(answer) && fits(answer)) return { answer: answer as T };
    } catch {
      // The same as an answer of another shape.
    }
    console.error(`iasp-mcp's answer for ${path} isn't what this release knows.`);
    return { problem: "iasp-mcp's answer can't be read." };
  };
  const withStage = (stage: string | null) => (stage ? { stage } : {});
  return {
    preview: (source, stage) =>
      askJson("/api/editor/preview", { source, ...withStage(stage) }, (a) => typeof a.html === "string" && Array.isArray(a.issues) && a.issues.every(isObject) && Array.isArray(a.warnings)),
    compare: (before, after, stage) => askJson("/api/editor/compare", { before, after, ...withStage(stage) }, (a) => Array.isArray(a.changes)),
    element: () => ask(ELEMENT_PATH),
  };
}
