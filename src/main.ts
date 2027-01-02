import type { Server } from "node:http";
import { openDb } from "./db.js";
import { createPublicServer } from "./public.js";
import { createServer } from "./server.js";
import { readSettings, SettingsError } from "./settings.js";
import { keySignIn } from "./sign-in.js";

try {
  const settings = readSettings(process.env);
  const db = openDb(settings.database);
  const server = createServer(db, settings, keySignIn(settings));
  server.on("error", (error) => {
    console.error(`${settings.site} can't listen on ${settings.host}:${settings.port}: ${error.message}`);
    db.close();
    process.exitCode = 1;
  });
  const addressOf = (s: Server) => {
    const at = s.address();
    return typeof at === "object" && at ? `${at.address}:${at.port}` : at;
  };
  const visitors = settings.publicPort === null ? null : createPublicServer(db, settings);
  // The app goes on without its public page: a port that is taken shouldn't stop anyone from writing.
  visitors?.on("error", (error) => console.error(`${settings.site} has no public page: it can't listen on ${settings.host}:${settings.publicPort}: ${error.message}`));
  server.listen(settings.port, settings.host, () => {
    console.error(`${settings.site} is listening on ${addressOf(server)}`);
    visitors?.listen(settings.publicPort!, settings.host, () => console.error(`${settings.site} has its public page on ${addressOf(visitors)}`));
  });
  // Answers what has already arrived, then closes the database.
  const stop = () => {
    const open = [server, ...(visitors?.listening ? [visitors] : [])];
    void Promise.all(open.map((s) => new Promise((done) => s.close(done)))).then(() => db.close());
    for (const s of open) s.closeIdleConnections();
  };
  process.once("SIGTERM", stop).once("SIGINT", stop);
} catch (error) {
  console.error(error instanceof SettingsError ? `This instance's settings need attention:\n${error.message}` : error);
  process.exitCode = 1;
}
