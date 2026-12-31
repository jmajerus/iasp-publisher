import { createHmac } from "node:crypto";
import type http from "node:http";
import { readForm, sameText } from "./body.js";
import { type Html, html } from "./html.js";
import { type Page, page, problem } from "./pages.js";
import type { Settings } from "./settings.js";

/**
 * A person signs in once in a browser with the site's key, and a cookie keeps them signed in. Being on the local network
 * is no sign-in, unlike for the other services on it: any program there, agents included, could then act as a person.
 */
export interface SignIn {
  /** The name of who sent a request, or null when they aren't signed in. */
  person(req: http.IncomingMessage): string | null;
  /** The cookie that keeps a browser signed in, or null when this isn't the key. */
  cookie(key: string): string | null;
}

export const SIGN_IN_PATH = "/sign-in";
export const SIGN_OUT_PATH = "/sign-out";
const COOKIE = "publisher_session";
const YEAR = 365 * 24 * 60 * 60; // in seconds
// Not `Secure`: the site is on the local network, over plain HTTP, where a browser wouldn't keep such a cookie.
const setCookie = (value: string, maxAge: number) => `${COOKIE}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; SameSite=Lax`;

export function keySignIn({ site, adminKey, authorName }: Pick<Settings, "site" | "adminKey" | "authorName">): SignIn {
  // Signed with the key, so that the cookie doesn't hold it and a new key signs every browser out. The time it ends is
  // in it, because a browser's own limit doesn't bind someone who copied it.
  const session = (ends: string) => `${ends}.${createHmac("sha256", adminKey).update(`iasp-publisher ${site} ${ends}`).digest("hex")}`;
  const now = () => Math.floor(Date.now() / 1000);
  return {
    person: (req) => {
      const sent = (req.headers.cookie ?? "").split(";").map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? "";
      const [ends] = sent.split(".");
      return sameText(sent, session(ends)) && Number(ends) > now() ? authorName : null;
    },
    cookie: (key) => (sameText(key, adminKey) ? setCookie(session(String(now() + YEAR)), YEAR) : null),
  };
}

/** An address on this site to go to after signing in. */
function placeHere(next: string | null): string {
  if (!next || !URL.canParse(next, "http://here")) return "/";
  const { origin, pathname, search } = new URL(next, "http://here");
  return origin === "http://here" && !pathname.startsWith("//") ? pathname + search : "/";
}

function form(next: string, newTab: boolean): Html {
  return html`<form method="post" action="${SIGN_IN_PATH}"${newTab && html` target="_blank"`}><input type="hidden" name="next" value="${next}">
<p><label>This site's key<br><input type="password" name="key" autocomplete="current-password" required autofocus></label></p>
<p><button>Sign in</button></p></form>`;
}

/** What someone who isn't signed in gets, for any address. */
export function signInFirst(site: string, req: http.IncomingMessage, url: URL): Page {
  // Their text is still in the browser, which can send it again.
  const unsent = req.method === "POST";
  const why = problem("This browser isn't signed in any more, so nothing was saved. Sign in here, in a new tab. Then come back and reload this page, which sends it again.");
  return { status: 401, body: page(site, null, "Sign in", html`<h1>Sign in</h1>${unsent && why}${form(unsent ? "/" : url.pathname + url.search, unsent)}`) };
}

/** Signing in and out; null for any other address. */
export async function signInPage(site: string, signIn: SignIn, req: http.IncomingMessage, url: URL): Promise<Page | null> {
  if (url.pathname === SIGN_IN_PATH && req.method === "GET" && signIn.person(req)) return { status: 303, body: "", location: "/" };
  if (req.method !== "POST" || (url.pathname !== SIGN_IN_PATH && url.pathname !== SIGN_OUT_PATH)) return null;
  const sent = await readForm(req, 16 * 1024);
  if (url.pathname === SIGN_OUT_PATH) return { status: 303, body: "", location: "/", cookie: setCookie("", 0) };
  const next = placeHere(sent.get("next"));
  const cookie = signIn.cookie((sent.get("key") ?? "").trim());
  if (cookie) return { status: 303, body: "", location: next, cookie };
  return { status: 401, body: page(site, null, "Sign in", html`<h1>Sign in</h1>${problem("That isn't this site's key.")}${form(next, false)}`) };
}
