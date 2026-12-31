import type http from "node:http";

export class BadRequest extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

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
