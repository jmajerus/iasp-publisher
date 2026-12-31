import { existsSync } from "node:fs";
import { backUp, checkIntegrity } from "./backup.js";
import { openDb, openExisting, schemaVersion } from "./db.js";
import { createServer } from "./server.js";
import { readContainerSettings, readSettings, type Settings, SettingsError } from "./settings.js";
import { accessSignIn } from "./sign-in.js";

const USAGE = `Usage: iasp-publisher <command>, with an instance's settings in the environment

  serve                                     start the server
  migrate                                   check the database and bring it up to this release's schema, making it if
                                            there is none
  settings                                  check a container's settings, and print its database, port and name
  schema                                    print the database's schema number
  backup <folder> [--name before-…] [--keep 14]
                                            copy the database, as the day's backup or under a name`;

function serve(settings: Settings): void {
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
}

async function main([command, ...args]: string[]): Promise<void> {
  const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  if (command === "serve") serve(readSettings(process.env));
  else if (command === "settings") {
    const { database, port, site } = readContainerSettings(process.env);
    console.log([database, port, site].join("\n"));
  } else if (command === "migrate" || command === "schema") {
    const { database } = readSettings(process.env);
    if (command === "migrate" && existsSync(database)) {
      const found = openExisting(database);
      checkIntegrity(found);
      found.close();
    }
    const db = command === "migrate" ? openDb(database) : openExisting(database);
    console.log(schemaVersion(db));
    db.close();
  } else if (command === "backup" && args[0] && !args[0].startsWith("--")) {
    const keep = option("--keep");
    console.log(await backUp(readSettings(process.env).database, args[0], { name: option("--name"), ...(keep ? { keep: Number(keep) } : {}) }));
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  console.error(error instanceof SettingsError ? `This instance's settings need attention:\n${error.message}` : error);
  process.exitCode = 1;
});
