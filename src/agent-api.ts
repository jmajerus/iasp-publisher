import type http from "node:http";
import { z } from "zod";
import { BadRequest, readBody, sameText } from "./body.js";
import { CLIENT, saveForAgent } from "./crediting.js";
import type { DB } from "./db.js";
import type { Iasp } from "./iasp.js";
import { GHOST, placesOf } from "./publications.js";
import { approvedVersion, listReviews, requestedChanges, stateOf } from "./reviews.js";
import type { Provenance } from "./provenance.js";
import { sendForAgent } from "./sending.js";
import { destinationsOf, type Settings } from "./settings.js";
import { currentVersion, getVersion, listPieces, listVersions, SaveError } from "./pieces.js";

/**
 * What iasp-mcp calls for agents, whose tools it has, and so can other applications that agents use. It can read
 * pieces, save versions and send them for review, and all of it is recorded as an agent's. There is no approving or
 * publishing here, and there never should be: those need a person's own sign-in.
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
/** Which agent, as the caller knows it from the connection. */
const AGENT = z.string().trim().min(1).max(200);
const SEND = z.strictObject({ version: z.string(), sent_by: AGENT });
const SAVE = z.strictObject({
  base_version: z.string().nullable(),
  source: z.string().optional(),
  changes: z.array(z.strictObject({ old_text: z.string(), new_text: z.string() })).max(500).optional(),
  // Not `credit`: an agent doesn't say who is credited.
  for: FOR.nullable().optional(),
  stage: z.enum(["final", "draft"]).nullable().optional(),
  csl: z.string().nullable().optional(),
  bibtex_content: z.string().nullable().optional(),
  saved_by: AGENT,
  /** What describes its client, for crediting it. */
  client: CLIENT.default({}),
});

function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const { path, message } = result.error.issues[0];
  throw new BadRequest(`${path.length ? `${path.join(".")}: ` : ""}${message}`);
}

/**
 * What to record for an agent's name from this caller, or null when it has no key of this site. The name is the
 * caller's to say. Which application it came through isn't: the key says that.
 */
function recordedAs(req: http.IncomingMessage, { agentKey, appKeys }: Pick<Settings, "agentKey" | "appKeys">): ((agent: string) => string) | null {
  const has = (key: string) => sameText(req.headers.authorization ?? "", `Bearer ${key}`);
  if (agentKey && has(agentKey)) return (agent) => agent;
  const app = appKeys.find(({ key }) => has(key));
  return app ? (agent) => `${agent}, through ${app.name}` : null;
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const text = await readBody(req, "application/json", MAX_BODY);
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest("The request isn't JSON.");
  }
}

const SAVE_STATUS = { saved: 201, unchanged: 200, stale: 409, "bad-changes": 422 } as const;
const SEND_STATUS = { sent: 201, "in-review": 200, approved: 200, stale: 409, "changes-requested": 409, errors: 422, "not-sent": 409 } as const;

export async function answerAgent(db: DB, settings: Pick<Settings, "site" | "agentKey" | "appKeys" | "targets" | "ghostDrafts" | "byHand">, iasp: Iasp, provenance: Provenance | null, req: http.IncomingMessage, url: URL): Promise<Answer> {
  // One answer for every reason, so that it helps nobody who is guessing.
  const named = recordedAs(req, settings);
  if (!named) return refusal(401, "This address is for iasp-mcp and the applications in this site's settings, each with its key.");
  const { site, targets, ghostDrafts } = settings;
  const address = /^pieces(?:\/([^/]+)(?:\/(versions|review))?)?$/.exec(url.pathname.slice(AGENT_API.length));
  if (!address) return refusal(404, "There is nothing at this address.");
  const [, name, part] = address;
  const query = Object.fromEntries(url.searchParams);
  try {
    if (req.method === "POST" && name && part === "review") {
      const { version, sent_by } = parsed(SEND, await readJson(req));
      if (!currentVersion(db, name)) return refusal(404, `There is no piece '${name}'.`);
      const result = await sendForAgent(db, iasp, ghostDrafts, name, version, named(sent_by));
      return { status: SEND_STATUS[result.result], body: { site, name, ...result } };
    }
    if (req.method === "GET" && part !== "review") {
      if (!name) return { status: 200, body: { site, ...listPieces(db, parsed(LIST, query)) } };
      if (part === "versions") {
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
      const post = reviews.find((r) => r.ghost)?.ghost?.id ?? null;
      const published = placesOf(db, name, destinationsOf(settings), reviews).map(({ destination, state, version, url, main }) => ({ destination, state, version, url, main, ...(destination === GHOST && { post_id: post }) }));
      return { status: 200, body: { site, name, current_version: current.version, review, published, ...found } };
    }
    if (req.method === "POST" && name && !part) {
      const { saved_by, client, ...request } = parsed(SAVE, await readJson(req));
      const result = await saveForAgent(db, provenance, name, request, named(saved_by), client, targets);
      return { status: SAVE_STATUS[result.result], body: { site, name, ...result } };
    }
    return refusal(405, part === "review" ? "Use POST to send a piece for review." : "Use GET to read, or POST to save a piece.");
  } catch (error) {
    if (error instanceof BadRequest) return refusal(error.status, error.message);
    if (error instanceof SaveError) return refusal(400, error.message);
    throw error;
  }
}
