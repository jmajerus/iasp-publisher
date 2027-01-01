import type { Details, FullVersion, Target } from "./pieces.js";
import type { GhostDetails, GhostDraft } from "./reviews.js";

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
/** A Ghost post's state, as far as it is used here. */
export interface GhostPost {
  /** `not in Ghost` when it was deleted. */
  outcome?: string;
  status?: string;
  title?: string;
  custom_excerpt?: string | null;
  tags?: { name?: string }[];
  /** What its tags say it was written for. Only iasp-mcp knows how a tag says that. */
  for?: Target[];
  /** The public address, once it is published. */
  url?: string;
  /** Another one means that the post was changed in between. */
  updated_at?: string;
  body_sha256?: string | null;
}
/** What a save writes besides the body, or null when the answer doesn't say. */
export const ghostDetails = ({ title, custom_excerpt: excerpt = null, tags }: GhostPost): GhostDetails | null =>
  typeof title === "string" && Array.isArray(tags) ? { title, excerpt, tags: tags.map((t) => String(t?.name)) } : null;

/** What the preview takes from a version, besides the source. */
export type PreviewDetails = Pick<Details, "stage" | "csl" | "bibtex_content" | "credit">;
export type Outcome<T> = { answer: T } | { problem: string };

export interface Iasp {
  /** With the saved quotes, library records, credit line and web images that iasp-mcp looks up for it. */
  preview(source: string, details: PreviewDetails): Promise<Outcome<Preview>>;
  /** What `<iasp-changes>` shows, passed on as it is. */
  compare(before: string, after: string, stage: string | null): Promise<Outcome<{ changes: unknown[] }>>;
  /** The script that defines `<iasp-changes>`. No copy is kept here, so it always fits the answers. */
  element(): Promise<Outcome<string>>;
  /**
   * Renders a version into a Ghost draft. With no post named it makes a new one, and never writes over a post that
   * is there, which may be made from someone else's source. It can't publish, nor change a published post.
   * `notFor` is what the piece was for before: the post would otherwise keep those tags, and be linked there too.
   */
  saveDraft(version: FullVersion, post: string | null, notFor: Target[]): Promise<Outcome<GhostDraft>>;
  post(id: string): Promise<Outcome<GhostPost>>;
  /** Publishing, which only a person may ask for. Absent when this site has no key for it. */
  live?: {
    /** What publishing `version` in a public post's place would write. `shown` is the version it has, unless its text was changed there. Changes nothing. */
    prepare(version: FullVersion, post: string, notFor: Target[], shown: { version: FullVersion; rendered_sha256: string } | null): Promise<Outcome<Prepared>>;
    /**
     * Publish what was sent, if the post is still as it was at `updatedAt`. `replacing` is the version to write, when
     * it isn't in the post yet.
     */
    publish(sent: GhostDraft, updatedAt: string, replacing: { version: FullVersion; notFor: Target[] } | null): Promise<Outcome<GhostPost>>;
  };
}
export interface Prepared {
  /** Its `preview_url` is the public post, which doesn't have this version. */
  draft: GhostDraft;
  /** The post as it is now. */
  now: GhostPost;
  /** The first place where words change though the source didn't there. */
  elsewhere: { before: string; after: string } | null;
}

export const ELEMENT_PATH = "/elements/iasp-editor.js";
/** Longer than iasp-mcp's own limit, so that its reason arrives. */
const TIMEOUT_MS = 35_000;
const READ_TIMEOUT_MS = 10_000;
/** Rendering, looking sources up and several calls to Ghost. */
const DRAFT_TIMEOUT_MS = 90_000;

export const isLink = (value: unknown): value is string => typeof value === "string" && URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export function iaspAt(base: string | null, timeoutMs = TIMEOUT_MS, publishKey: string | null = null): Iasp {
  const ask = async (path: string, body?: object, limitMs = timeoutMs, headers = {}): Promise<Outcome<string>> => {
    if (!base) return { problem: "This site isn't set up to reach iasp-mcp." };
    try {
      const res = await fetch(base + path, {
        ...(body ? { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(limitMs),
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
  const askJson = async <T>(path: string, body: object, fits: (value: Record<string, unknown>) => boolean, limitMs?: number, headers?: object): Promise<Outcome<T>> => {
    const got = await ask(path, body, limitMs, headers);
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
  /** One of its MCP tools. Its server keeps no session, so a call is a single request. */
  const tool = async <T>(name: string, args: object, fits: (value: Record<string, unknown>) => boolean, limitMs?: number): Promise<Outcome<T>> => {
    const got = await ask("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, limitMs);
    if ("problem" in got) return got;
    try {
      const { result, error } = JSON.parse(got.answer) as { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { message?: string } };
      const text = result?.content?.[0]?.text ?? error?.message ?? "";
      if (error || result?.isError) return { problem: `iasp-mcp answered: ${text}` };
      const answer: unknown = JSON.parse(text);
      if (isObject(answer) && fits(answer)) return { answer: answer as T };
    } catch {
      // The same as an answer of another shape.
    }
    console.error(`iasp-mcp's answer from ${name} isn't what this release knows.`);
    return { problem: "iasp-mcp's answer can't be read." };
  };
  const isDraft = (a: Record<string, unknown>) =>
    typeof a.id === "string" && typeof a.title === "string" && [a.preview_url, a.editor_url, a.url_when_published].every(isLink) && isSha(a.rendered_sha256) && Array.isArray(a.warnings);
  const withStage = (stage: string | null) => (stage ? { stage } : {});
  /** The same for the preview and the draft, so that they agree. */
  const withDetails = (d: PreviewDetails) => ({
    ...withStage(d.stage),
    ...(d.csl ? { csl: d.csl } : {}),
    ...(d.bibtex_content ? { bibtex_content: d.bibtex_content } : {}),
    ...(d.credit ? { credit: { provenance: d.credit, placement: "titlepage" } } : {}),
  });
  const asVersion = (v: FullVersion, notFor: Target[] = []) => ({ markdown: v.source, ...(v.for ? { for: v.for } : {}), ...(notFor.length ? { not_for: notFor } : {}), ...withDetails(v) });
  const readPost = (id: string, limitMs?: number) => tool<GhostPost>("get_ghost_post", { post_id: id }, () => true, limitMs);
  const isSha = (value: unknown) => /^[0-9a-f]{64}$/.test(String(value));
  const liveWith = (key: object): NonNullable<Iasp["live"]> => ({
    prepare: async (v, post, notFor, shown) => {
      type Answer = Pick<GhostDraft, "id" | "title" | "editor_url" | "rendered_sha256" | "details" | "iasp" | "warnings"> & { replaces: GhostPost & { url: string; updated_at: string }; changes_elsewhere: Prepared["elsewhere"] };
      const got = await askJson<Answer>(
        "/api/ghost/prepare",
        { post_id: post, version: asVersion(v, notFor), ...(shown && { live: { version: asVersion(shown.version), rendered_sha256: shown.rendered_sha256 } }) },
        (a) => typeof a.id === "string" && typeof a.title === "string" && isLink(a.editor_url) && isSha(a.rendered_sha256) && isObject(a.details) && isObject(a.replaces) && isLink(a.replaces.url) && typeof a.replaces.updated_at === "string" && Array.isArray(a.warnings),
        DRAFT_TIMEOUT_MS,
        key,
      );
      if ("problem" in got) return got;
      const { id, title, editor_url, rendered_sha256, details, iasp, warnings, replaces: now, changes_elsewhere: elsewhere } = got.answer;
      const draft = { id, title, preview_url: now.url, editor_url, url_when_published: now.url, rendered_sha256, details, iasp: iasp ?? null, warnings: warnings.map(String), replaces: { updated_at: now.updated_at } };
      return { answer: { draft, now, elsewhere: elsewhere ?? null } };
    },
    publish: (sent, updated_at, replacing) =>
      askJson<GhostPost>(
        "/api/ghost/publish",
        { post_id: sent.id, updated_at, rendered_sha256: sent.rendered_sha256, ...(replacing && { version: asVersion(replacing.version, replacing.notFor) }) },
        (a) => a.status === "published" && isLink(a.url) && a.body_sha256 === sent.rendered_sha256,
        DRAFT_TIMEOUT_MS,
        key,
      ),
  });
  return {
    preview: (source, details) =>
      askJson("/api/editor/preview", { source, look_up: true, ...withDetails(details) }, (a) => typeof a.html === "string" && Array.isArray(a.issues) && a.issues.every(isObject) && Array.isArray(a.warnings)),
    compare: (before, after, stage) => askJson("/api/editor/compare", { before, after, ...withStage(stage) }, (a) => Array.isArray(a.changes)),
    element: () => ask(ELEMENT_PATH),
    saveDraft: async (v, post, notFor) => {
      const send = (at: object) =>
        tool<GhostDraft>(
          "publish_to_ghost",
          { ...asVersion(v, notFor), ...at },
          isDraft,
          DRAFT_TIMEOUT_MS,
        );
      let got = await send(post ? { post_id: post } : { create_only: true });
      // Someone deleted the post in Ghost.
      if (post && "problem" in got && got.problem.includes("Ghost has no post with id")) got = await send({ create_only: true });
      if ("problem" in got) return got;
      const { id, title, preview_url, editor_url, url_when_published, rendered_sha256, iasp, warnings } = got.answer;
      // Read back, because Ghost keeps what the source doesn't give, such as tags that a person added.
      const now = await readPost(id, READ_TIMEOUT_MS);
      const details = "answer" in now && now.answer.body_sha256 === rendered_sha256 ? ghostDetails(now.answer) : null;
      return { answer: { id, title, preview_url, editor_url, url_when_published, rendered_sha256, details, iasp: iasp ?? null, warnings: warnings.map(String) } };
    },
    post: (id) => readPost(id),
    ...(publishKey && { live: liveWith({ authorization: `Bearer ${publishKey}` }) }),
  };
}
