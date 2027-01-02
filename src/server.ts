import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { AGENT_API, answerAgent } from "./agent-api.js";
import { CREDIT_PREVIEW_PATH, creditPage, creditPreview } from "./credit-page.js";
import { type DB, schemaVersion } from "./db.js";
import { BadRequest } from "./body.js";
import { editingPage, startEditor, START_PATH, TYPORA_SCRIPT_PATH, typoraScript } from "./editing.js";
import { ELEMENT_PATH, type Iasp, iaspAt } from "./iasp.js";
import { type Page, readingPage } from "./pages.js";
import { type Provenance, PROVENANCE_ELEMENT_PATH, provenanceAt } from "./provenance.js";
import { countPublished } from "./publications.js";
import { FINISHED_SCRIPT_PATH, finishedScript, publishingPage } from "./publishing.js";
import { reviewPage } from "./reviewing.js";
import type { Settings } from "./settings.js";
import { type SignIn, signInFirst, signInPage } from "./sign-in.js";
import { answerWorking, WORKING_API } from "./working.js";

/** What tools/deploy.mjs wrote about this release; null when run from a checkout. */
export interface Release {
  id: string;
  /** When it was deployed. A release from before this was recorded has none. */
  at?: string;
  branch: string;
  commit: string;
  dirty: boolean;
}
function readRelease(): Release | null {
  const file = new URL("../release.json", import.meta.url);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Release) : null;
}
const RELEASE = readRelease();

// A preview, in its frame, keeps to this policy too: that is what the data: images and fonts are for.
const HEADERS = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; font-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
};

const TYPES = { json: "application/json", html: "text/html; charset=utf-8", script: "text/javascript; charset=utf-8", text: "text/plain; charset=utf-8" };

export function send(req: http.IncomingMessage, res: http.ServerResponse, status: number, type: keyof typeof TYPES, body: string, headers: Record<string, string> = {}): void {
  res
    .writeHead(status, { ...HEADERS, "content-type": TYPES[type], "content-length": Buffer.byteLength(body), ...headers })
    .end(req.method === "HEAD" ? undefined : body);
}
const sendJson = (req: http.IncomingMessage, res: http.ServerResponse, status: number, body: unknown, headers?: Record<string, string>) =>
  send(req, res, status, "json", JSON.stringify(body), headers);

/** Came through Cloudflare. Nothing that belongs here does. */
const fromOutside = (req: http.IncomingMessage) => ["cf-ray", "cf-connecting-ip", "cdn-loop", "cf-visitor", "cf-access-jwt-assertion"].some((h) => h in req.headers);

/**
 * What a deploy or a monitor asks. It answers anyone who reaches the port, so of what is stored it says only how much is
 * public. `service` and `deployed` are as authoring-ops-mcp reads them from every service (its docs/health-contract.md).
 */
function health(db: DB, site: string): { status: number; body: object } {
  try {
    const { id: _, ...deployed } = RELEASE ?? {};
    return { status: 200, body: { ok: true, service: "iasp-publisher", site, ...(RELEASE && { deployed }), release: RELEASE, schema: schemaVersion(db), published: countPublished(db) } };
  } catch (error) {
    console.error(error);
    return { status: 503, body: { ok: false, site, release: RELEASE, error: "The database can't be read." } };
  }
}

export function createServer(db: DB, settings: Pick<Settings, "site" | "agentKey" | "appKeys" | "targets" | "iaspMcp" | "provenanceMcp" | "ghostDrafts" | "ghostPublishKey" | "byHand">, signIn: SignIn, iasp: Iasp = iaspAt(settings.iaspMcp, undefined, settings.ghostPublishKey), provenance: Provenance | null = provenanceAt(settings.provenanceMcp)): http.Server {
  const { site } = settings;
  const answer = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const target = req.url ?? "/";
    if (!URL.canParse(target, "http://localhost")) return sendJson(req, res, 400, { error: "The address can't be read." });
    const url = new URL(target, "http://localhost");
    const path = url.pathname;
    if (fromOutside(req)) return sendJson(req, res, 403, { error: "This app is for the local network only." });
    const reading = req.method === "GET" || req.method === "HEAD";
    const wrongMethod = () => sendJson(req, res, 405, { error: "Use GET." }, { allow: "GET, HEAD" });

    if (path === "/health") {
      if (!reading) return wrongMethod();
      const { status, body } = health(db, site);
      return sendJson(req, res, status, body);
    }

    if (path.startsWith(AGENT_API)) {
      const { status, body } = await answerAgent(db, settings, iasp, provenance, req, url);
      return sendJson(req, res, status, body);
    }

    if (path.startsWith(WORKING_API)) {
      const { status, body } = await answerWorking(db, req, url);
      return sendJson(req, res, status, body);
    }

    const sendPage = (page: Page) =>
      send(req, res, page.status, "html", page.body, { ...(page.location && { location: page.location }), ...(page.cache && { "cache-control": page.cache }), ...(page.cookie && { "set-cookie": page.cookie }) });
    const signing = await signInPage(site, signIn, req, url);
    if (signing) return sendPage(signing);
    // Everything below needs a sign-in, and whether an address exists isn't said without one.
    const person = signIn.person(req);
    if (!person) return sendPage(signInFirst(site, req, url));
    if (reading || req.method === "POST") {
      const form =
        (await editingPage(db, settings, person, iasp, req, url)) ??
        (await creditPage(db, settings, person, provenance, req, url)) ??
        (await reviewPage(db, settings, person, iasp, provenance, req, url)) ??
        (await publishingPage(db, settings, person, iasp, req, url));
      if (form) return sendPage(form);
    }
    if (path === CREDIT_PREVIEW_PATH && req.method === "POST") {
      const { status, body } = await creditPreview(provenance, person, req);
      return sendJson(req, res, status, body);
    }
    if (path === START_PATH && req.method === "POST") {
      const { status, body } = await startEditor(db, req);
      return sendJson(req, res, status, body);
    }
    if (!reading) return wrongMethod();
    if (path === PROVENANCE_ELEMENT_PATH) {
      const script = await provenance?.element();
      return script ? send(req, res, 200, "script", script) : sendJson(req, res, 502, { error: "provenance-mcp can't be reached right now." });
    }
    if (path === FINISHED_SCRIPT_PATH) return send(req, res, 200, "script", finishedScript());
    if (path === TYPORA_SCRIPT_PATH) return send(req, res, 200, "script", typoraScript());
    if (path === ELEMENT_PATH) {
      const got = await iasp.element();
      return "answer" in got ? send(req, res, 200, "script", got.answer) : sendJson(req, res, 502, { error: got.problem });
    }
    sendPage(await readingPage(db, site, person, iasp, url));
  };

  return http.createServer({ requestTimeout: 30_000 }, (req, res) => {
    answer(req, res).catch((error: unknown) => {
      const refused = error instanceof BadRequest;
      if (!refused) console.error(error);
      if (res.headersSent) return void res.destroy();
      if (refused) sendJson(req, res, error.status, { error: error.message });
      else sendJson(req, res, 500, { error: "The server failed to answer." });
    });
  });
}
