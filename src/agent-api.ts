import { createHash, timingSafeEqual } from "node:crypto";
import type http from "node:http";
import { z } from "zod";
import { BadRequest, readBody } from "./body.js";
import { CLIENT, saveForAgent } from "./crediting.js";
import type { DB } from "./db.js";
import { approvedVersion, listReviews, requestedChanges, stateOf } from "./reviews.js";
import type { Provenance } from "./provenance.js";
import type { Settings } from "./settings.js";
import { currentVersion, getVersion, listPieces, listVersions, SaveError } from "./pieces.js";

/**
 * What iasp-mcp calls for agents, whose tools it has. It can read pieces and save versions, and everything it saves is
 * recorded as an agent's. There is no approving or publishing here, and there never should be: those need a person's
 * own sign-in.
 */
export const AGENT_API = "/api/agent/";

const MAX_BODY = 4 * 1024 * 1024;

export interface Answer {
  status: number;
  body: object;
}
const refusal = (status: number, error: string): Answer => ({ status, body: { error } });

const FOR = z.strictObject({ kind: z.string().max(100), id: z.string().max(200) });
const LIST = z.strictObject({
  query: z.string().max(200).optional(),
  /** `catalogue:tides` */
  for: z
    .string()
    .max(301)
    .regex(/^[^:]+:[^:]+$/, "write it as <kind>:<id>")
    .transform((text) => ({ kind: text.split(":")[0], id: text.split(":")[1] }))
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
const READ = z.strictObject({ version: z.string().optional() });
const SAVE = z.strictObject({
  base_version: z.string().nullable(),
  source: z.string().optional(),
  changes: z.array(z.strictObject({ old_text: z.string(), new_text: z.string() })).max(500).optional(),
  // Not `credit`: an agent doesn't say who is credited.
  for: FOR.nullable().optional(),
  stage: z.enum(["final", "draft"]).nullable().optional(),
  csl: z.string().nullable().optional(),
  bibtex_content: z.string().nullable().optional(),
  /** Which agent, as iasp-mcp knows it from the connection. */
  saved_by: z.string().trim().min(1).max(200),
  /** What describes its client, for crediting it. */
  client: CLIENT.default({}),
});

function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const { path, message } = result.error.issues[0];
  throw new BadRequest(`${path.length ? `${path.join(".")}: ` : ""}${message}`);
}

const digest = (text: string) => createHash("sha256").update(text).digest();
const hasKey = (req: http.IncomingMessage, key: string) => timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${key}`));
/** Came through Cloudflare. iasp-mcp calls over the local network, so nothing that did is from it. */
const fromOutside = (req: http.IncomingMessage) => ["cf-ray", "cf-connecting-ip", "cdn-loop", "cf-visitor", "cf-access-jwt-assertion"].some((h) => h in req.headers);

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const text = await readBody(req, "application/json", MAX_BODY);
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest("The request isn't JSON.");
  }
}

const SAVE_STATUS = { saved: 201, unchanged: 200, stale: 409, "bad-changes": 422 } as const;

export async function answerAgent(db: DB, { site, agentKey: key, targets }: Pick<Settings, "site" | "agentKey" | "targets">, provenance: Provenance | null, req: http.IncomingMessage, url: URL): Promise<Answer> {
  // One answer for every reason, so that it helps nobody who is guessing.
  if (!key || fromOutside(req) || !hasKey(req, key)) return refusal(401, "This address is for iasp-mcp, with this site's key.");
  const address = /^pieces(?:\/([^/]+)(\/versions)?)?$/.exec(url.pathname.slice(AGENT_API.length));
  if (!address) return refusal(404, "There is nothing at this address.");
  const [, name, versionsOnly] = address;
  const query = Object.fromEntries(url.searchParams);
  try {
    if (req.method === "GET") {
      if (!name) return { status: 200, body: { site, ...listPieces(db, parsed(LIST, query)) } };
      if (versionsOnly) {
        parsed(z.strictObject({}), query);
        const versions = listVersions(db, name);
        return versions.length ? { status: 200, body: { site, name, versions } } : refusal(404, `There is no piece '${name}'.`);
      }
      const { version } = parsed(READ, query);
      const current = currentVersion(db, name);
      if (!current) return refusal(404, `There is no piece '${name}'.`);
      const found = version === undefined ? current : getVersion(db, name, version);
      if (!found) return refusal(404, `'${name}' has no version '${version}'.`);
      const reviews = listReviews(db, name);
      const review = { state: stateOf(current.version, reviews), approved_version: approvedVersion(reviews), changes_requested: requestedChanges(reviews) };
      return { status: 200, body: { site, name, current_version: current.version, review, ...found } };
    }
    if (req.method === "POST" && name && !versionsOnly) {
      const { saved_by, client, ...request } = parsed(SAVE, await readJson(req));
      const result = await saveForAgent(db, provenance, name, request, saved_by, client, targets);
      return { status: SAVE_STATUS[result.result], body: { site, name, ...result } };
    }
    return refusal(405, "Use GET to read, or POST to save a piece.");
  } catch (error) {
    if (error instanceof BadRequest) return refusal(error.status, error.message);
    if (error instanceof SaveError) return refusal(400, error.message);
    throw error;
  }
}
