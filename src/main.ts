import { openDb } from "./db.js";
import { createServer } from "./server.js";
import { readSettings, SettingsError } from "./settings.js";
import { accessSignIn } from "./sign-in.js";

try {
  const settings = readSettings(process.env);
  const db = openDb(settings.database);
  const server = createServer(db, settings, accessSignIn(settings));
  server.on("error", (error) => {
    console.error(`${settings.site} can't listen on ${settings.host}:${settings.port}: ${error.message}`);
    db.close();
    process.exitCode = 1;
  });
  server.listen(settings.port, settings.host, () => {
    const at = server.address();
    console.error(`${settings.site} is listening on ${typeof at === "object" && at ? `${at.address}:${at.port}` : at}`);
  });
  // Answers what has already arrived, then closes the database.
  const stop = () => {
    server.close(() => db.close());
    server.closeIdleConnections();
  };
  process.once("SIGTERM", stop).once("SIGINT", stop);
} catch (error) {
  console.error(error instanceof SettingsError ? `This instance's settings need attention:\n${error.message}` : error);
  process.exitCode = 1;
}
