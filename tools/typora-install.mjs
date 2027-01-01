#!/usr/bin/env node
// Sets this computer up for "Edit in Typora". See docs/typora.md.
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { HOSTS } from "./host.mjs";
import { CONFIG } from "./iasp-edit.mjs";

const USAGE = `Usage: npm run typora:install [-- --editor <command>] [--folder <folder>]
  --editor  the program that opens the files, such as code (default: typora)
  --folder  where the files are kept (default: Publishing, in your documents)`;

function main() {
  const { editor, folder } = parseArgs({ options: { editor: { type: "string" }, folder: { type: "string" } } }).values;
  if (process.platform !== "linux") throw new Error("This works on a Linux desktop only.");
  const before = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {};
  const command = editor ? [editor] : (before.command ?? ["typora"]);
  if (spawnSync("sh", ["-c", 'command -v "$1"', "sh", command[0]]).status !== 0) throw new Error(`There is no program '${command[0]}' on this computer. Name another with --editor.`);
  const documents = spawnSync("xdg-user-dir", ["DOCUMENTS"], { encoding: "utf8" }).stdout?.trim() || join(homedir(), "Documents");
  const data = process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
  const config = {
    command,
    folder: folder ? resolve(folder) : (before.folder ?? join(documents, "Publishing")),
    state: join(process.env.XDG_STATE_HOME || join(homedir(), ".local/state"), "iasp-edit"),
    sites: Object.fromEntries(Object.entries(HOSTS).map(([site, host]) => [`http://${host}:8000`, site])),
  };

  // A copy, so that it goes on working whatever this checkout is switched to.
  const helper = join(data, "iasp-edit", "iasp-edit.mjs");
  const applications = join(data, "applications");
  for (const dir of [join(data, "iasp-edit"), applications, join(CONFIG, "..")]) mkdirSync(dir, { recursive: true });
  copyFileSync(new URL("iasp-edit.mjs", import.meta.url), helper);
  chmodSync(helper, 0o755);
  const label = command[0] === "typora" ? "Typora" : basename(command[0]);
  writeFileSync(CONFIG, `${JSON.stringify(config, null, 2)}\n`);
  // Only where it is needed: on a plain desktop, xdg-open doesn't understand quotes.
  const quoted = (path) => /^[\w/.@:+-]+$/.test(path) ? path : `"${path.replace(/(["`$\\])/g, "\\$1").replaceAll("%", "%%")}"`;
  writeFileSync(
    join(applications, "iasp-edit.desktop"),
    `[Desktop Entry]\nType=Application\nName=${label} for the publishing app\nComment=Opens a text from the publishing app, and sends back what is saved\nExec=${quoted(process.execPath)} ${quoted(helper)} %u\nMimeType=x-scheme-handler/iasp-edit;\nNoDisplay=true\nTerminal=false\n`,
  );
  const ran = spawnSync("xdg-mime", ["default", "iasp-edit.desktop", "x-scheme-handler/iasp-edit"], { stdio: "inherit" });
  if (ran.error || ran.status !== 0) throw new Error("The desktop couldn't be told about the link (xdg-mime).");
  spawnSync("update-desktop-database", [applications], { stdio: "ignore" }); // not on every desktop, nor needed on all
  console.log(`“Edit in Typora” now opens ${command[0]}, with the files in ${config.folder}.`);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  if (error.code?.startsWith("ERR_PARSE_ARGS")) console.error(USAGE);
  process.exitCode = 1;
}
