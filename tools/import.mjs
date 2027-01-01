#!/usr/bin/env node
// Copies pieces from a file into one instance, on its container (docs/operations.md).
import { readFileSync } from "node:fs";
import { asRoot, hostOf, HOSTS } from "./host.mjs";

const [instance, file, flag, ...rest] = process.argv.slice(2);
const host = hostOf(instance);
if (!host || !file || rest.length || (flag && flag !== "--apply")) {
  console.error(`Usage: npm run import -- <${Object.keys(HOSTS).join(" | ")}> <file> [--apply]

  Without --apply, it says what it would do and changes nothing.`);
  process.exitCode = 2;
} else {
  try {
    // As a unit of the same name as a deploy, so that neither runs during the other.
    asRoot(
      host,
      `set -euo pipefail
cd /opt/iasp-publisher/current
[ -f dist/import.js ] || { echo "The release that runs there can't import yet: deploy this one first." >&2; exit 1; }
exec runuser -u publisher -- env PUBLISHER_DB=/var/lib/iasp-publisher/publisher.db node --env-file=/etc/iasp-publisher/env dist/import.js "$@"`,
      flag ? [flag] : [],
      readFileSync(file),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
