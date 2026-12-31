import type { SignIn } from "../src/sign-in.js";

/** For tests of what comes after signing in: whoever `person` names is signed in, and nobody when it gives null. */
export const signedInAs = (person: () => string | null): SignIn => ({ person, cookie: () => null });
