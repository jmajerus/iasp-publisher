import { createHash, timingSafeEqual } from "node:crypto";
import type http from "node:http";

export class BadRequest extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const digest = (text: string) => createHash("sha256").update(text).digest();
/** Compares a secret, in a time that tells nothing about it. */
export const sameText = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/** A request's body as text, when it is of the one type that is expected. */
export async function readBody(req: http.IncomingMessage, type: string, limit: number): Promise<string> {
  if ((req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase() !== type) throw new BadRequest(`Send ${type}.`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    // The rest is still read, though not kept: a body left half read would block the next request on this connection.
    if (size > limit) chunks.length = 0;
    else chunks.push(chunk);
  }
  if (size > limit) throw new BadRequest(`The request is larger than ${limit / 1024 / 1024} MB.`, 413);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new BadRequest("The request isn't in UTF-8.");
  }
}

/** Browsers send Sec-Fetch-Site over HTTPS and to localhost only. On the local network, over plain HTTP, there is Origin. */
const fromHere = (req: http.IncomingMessage) => {
  const { "sec-fetch-site": from, origin = "", host } = req.headers;
  const here = from === undefined ? URL.canParse(origin) && new URL(origin).host === host : from === "same-origin";
  if (!here) throw new BadRequest("Send this from the site's own form, in an up-to-date browser.", 403);
};

/**
 * A form that a person sent from this site's own page. Another site's page can make a signed-in browser post here, but
 * the browser says where a request came from, and a page can't change what it says.
 */
export async function readForm(req: http.IncomingMessage, limit: number): Promise<URLSearchParams> {
  fromHere(req);
  return new URLSearchParams(await readBody(req, "application/x-www-form-urlencoded", limit));
}

/** What a script on this site's own page sent. */
export async function readJsonForm(req: http.IncomingMessage, limit: number): Promise<unknown> {
  fromHere(req);
  const text = await readBody(req, "application/json", limit);
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest("The request isn't JSON.");
  }
}
