import type { IncomingMessage } from "node:http";
import { createRemoteJWKSet, errors, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from "jose";
import type { Settings } from "./settings.js";

/**
 * Who sent a request, from the token that Cloudflare Access signs and puts on it.
 *
 * An agent signs in through its owner's account, so its token names the same person. What tells them apart is the
 * `oauth` claim: Access adds it to a token that an MCP client got, and a browser's sign-in has none. Only a person may
 * approve or publish, so whatever isn't clearly a browser's sign-in is an agent.
 *
 * Unlike the other services on this network, being on the LAN is no sign-in here. It would let any program on it,
 * agents included, act as a person.
 */
export type Caller =
  | { kind: "person"; name: string; email: string }
  /** `client` is the host the MCP client signed in from, such as `claude.ai`; null when the token doesn't say. */
  | { kind: "agent"; for: string; client: string | null };

export class SignInError extends Error {
  constructor(
    readonly status: 401 | 403 | 503,
    message: string,
  ) {
    super(message);
  }
}

export type SignIn = (req: IncomingMessage) => Promise<Caller>;

function clientHost(oauth: unknown): string | null {
  const uri = oauth && typeof oauth === "object" ? (oauth as Record<string, unknown>).client_redirect_uri : undefined;
  try {
    return typeof uri === "string" ? new URL(uri).hostname || null : null;
  } catch {
    return null;
  }
}

export function callerOf(payload: JWTPayload, people: Settings["people"]): Caller {
  const email = typeof payload.email === "string" ? payload.email.trim().toLowerCase() : "";
  const name = people.get(email);
  // Which Access application issued the token isn't checked, as in the other services, so this list is what keeps out
  // someone let into another application of the team.
  if (!name) throw new SignInError(403, "This sign-in isn't on the list of people who may use this site.");
  return "oauth" in payload ? { kind: "agent", for: name, client: clientHost(payload.oauth) } : { kind: "person", name, email };
}

export function accessSignIn(
  { accessTeam, people }: Pick<Settings, "accessTeam" | "people">,
  keys: JWTVerifyGetKey = createRemoteJWKSet(new URL("/cdn-cgi/access/certs", accessTeam), { timeoutDuration: 5000 }),
): SignIn {
  return async (req) => {
    const token = req.headers["cf-access-jwt-assertion"];
    if (token === undefined) throw new SignInError(401, "Sign in through Cloudflare Access, at this site's public address.");
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(String(token), keys, { issuer: accessTeam, algorithms: ["RS256"], requiredClaims: ["sub", "exp", "iat"] }));
    } catch (error) {
      // jose's plain JOSEError, and anything that isn't one, is a failure to fetch the keys: nothing is known of the token.
      const unchecked = !(error instanceof errors.JOSEError) || error.constructor === errors.JOSEError || error instanceof errors.JWKSTimeout || error instanceof errors.JWKSInvalid;
      if (unchecked) {
        console.error("Access keys:", error);
        throw new SignInError(503, "Cloudflare Access can't be reached to check this sign-in. Try again in a moment.");
      }
      throw new SignInError(403, "This sign-in isn't valid, or has run out. Sign in again.");
    }
    return callerOf(payload, people);
  };
}
