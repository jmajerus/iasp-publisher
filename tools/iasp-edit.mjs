#!/usr/bin/env node
// @ts-check
// Opens a text from the publishing app in an editor on this computer, and sends the app what is saved there.
//
// A link on the app's editing page starts it: iasp-edit:http://<the app>/api/working/<id>. tools/typora-install.mjs puts a
// copy of this file where the desktop finds it, so it uses nothing else from this repository.
//
// It writes a text to a new file once, and after that only the editor writes there. An editor that has the file open with
// changes of its own could otherwise put an old text back over a new one without anyone noticing.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const CONFIG = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "iasp-edit.json");
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TICK_MS = 500;
/** How many ticks between two questions to the app, which also tell it that this computer is there. */
const ASK_EVERY = 10;
/** Left open and untouched for a week, a text is taken to be finished with. The page then says that it isn't linked. */
const IDLE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @typedef {{ sites: Record<string, string>, folder: string, state: string }} Config `sites` has each app's address, and the name of its folder
 * @typedef {{ status?: number, offline?: boolean, error?: string, piece?: string, source?: string, revision?: number }} Answer
 * @typedef {{ owner: string, address: string, file: string, sent: string, trying: string | null, revision: number }} Mine
 */

const missing = (/** @type {NodeJS.ErrnoException} */ error) => (error.code === "ENOENT" ? null : Promise.reject(error));
/** A file's text exactly as it is, or null when there is no such file. @param {string} file */
const read = (file) => readFile(file).then((bytes) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes), missing);
const signature = (/** @type {string} */ file) => stat(file, { bigint: true }).then((s) => `${s.ino} ${s.size} ${s.mtimeNs}`, missing);

/**
 * Only the apps that were named when this was installed can have a text opened: any web page can have such a link.
 * @param {string} link
 * @param {Config["sites"]} sites
 */
export function readLink(link, sites) {
  const address = link.replace(/^iasp-edit:/, "");
  const url = URL.canParse(address) ? new URL(address) : null;
  const site = url && Object.hasOwn(sites, url.origin) ? sites[url.origin] : null;
  if (!url || !site) throw new Error(`This computer isn't set up to edit texts from ${url?.host || "there"}.`);
  if (!/^\/api\/working\/[\w-]{16,64}$/.test(url.pathname)) throw new Error("The link isn't one for editing a text.");
  return { site, address: url.origin + url.pathname };
}

/**
 * What the app answers, or `offline` when it doesn't.
 * @param {string} address
 * @param {Record<string, string>} [query]
 * @param {RequestInit} [init]
 * @returns {Promise<Answer>}
 */
async function ask(address, query, init) {
  try {
    const res = await fetch(`${address}?${new URLSearchParams({ helper: "1", ...query })}`, { ...init, redirect: "error", signal: AbortSignal.timeout(15_000) });
    const body = /** @type {Answer} */ (await res.json());
    return res.status >= 500 ? { offline: true } : { status: res.status, ...body };
  } catch {
    return { offline: true };
  }
}
/** @param {string} address @param {string} source @param {number} revision */
const put = (address, source, revision) => ask(address, {}, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ source, revision }) });

/** @param {string} folder @param {string} name @param {string} text */
async function newFile(folder, name, text) {
  await mkdir(folder, { recursive: true });
  for (let n = 1; ; n++) {
    const file = join(folder, `${name}${n > 1 ? ` ${n}` : ""}.md`);
    try {
      await writeFile(file, text, { flag: "wx" });
      return file;
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== "EEXIST") throw error;
    }
  }
}

/**
 * Ends when the text isn't edited from here any more, and says why.
 * @param {string} link
 * @param {Config} config
 * @param {{ launch: (file: string) => void, notify: (title: string, text: string) => void, tickMs?: number, idleMs?: number }} desktop
 */
export async function edit(link, { sites, folder, state }, { launch, notify, tickMs = TICK_MS, idleMs = IDLE_MS }) {
  const { site, address } = readLink(link, sites);
  const first = await ask(address);
  if (first.offline) throw new Error("The publishing app can't be reached. Nothing was opened.");
  if (first.status !== 200) throw new Error(first.error ?? "The app doesn't have this text.");
  const { piece, source, revision } = first;
  if (typeof piece !== "string" || !NAME.test(piece) || typeof source !== "string" || typeof revision !== "number") throw new Error("The app's answer can't be read.");

  // What this computer knows of the piece's text: the file it is in, and what of it the app has.
  const record = join(state, site, `${piece}.json`);
  const recorded = async () => /** @type {Mine | null} */ (JSON.parse((await read(record)) ?? "null"));
  const last = await recorded().catch(() => null);
  const there = last && (await read(last.file));
  /** @type {Mine} */
  const mine = { owner: randomUUID(), address, file: "", sent: source, trying: null, revision };
  // The same file goes on when it has this text, or has more than the app was sent.
  const goesOn = typeof there === "string" && (there === source || (last?.address === address && [last.sent, last.trying].includes(source)));
  mine.file = goesOn && last ? last.file : await newFile(join(folder, site), piece, source);
  const keep = async () => {
    await mkdir(dirname(record), { recursive: true });
    await writeFile(`${record}.${mine.owner}`, JSON.stringify(mine), { mode: 0o600 });
    await rename(`${record}.${mine.owner}`, record);
  };
  await keep();
  launch(mine.file);

  const called = `“${basename(mine.file)}”`;
  const stays = `What you wrote is still in ${mine.file}.`;
  /** @type {string | null} */
  let pending = null;
  let offline = false;
  /** @type {string | null} */
  let refused = null;
  /** @type {string | null} */
  let seen = null; // the file as it was a tick ago
  /** @type {string | null} */
  let taken = null; // the file as it was when last read
  let active = Date.now();
  for (let tick = 1; ; tick++) {
    await new Promise((done) => setTimeout(done, tickMs));
    const now = await recorded().catch(() => mine);
    if (now?.owner !== mine.owner) {
      // Opened again: another copy of this program goes on.
      if (now && now.file !== mine.file) notify(`${called} isn't linked to the app any more`, `The text you are editing now is in ${now.file}.`);
      return "opened again";
    }
    const is = await signature(mine.file);
    // Two ticks the same, so that a file isn't read while the editor writes it.
    if (is && is === seen && is !== taken) {
      taken = is;
      try {
        const text = await read(mine.file);
        pending = text === null || text === mine.sent ? null : text;
        refused = null;
      } catch {
        notify(`${called} isn't sent to the app`, "It isn't in UTF-8.");
      }
      active = Date.now();
    }
    seen = is;
    if (Date.now() - active > idleMs) return "idle";

    const due = tick % ASK_EVERY === 0;
    /** @type {string | null} */
    const sending = pending !== null && pending !== refused && (!offline || due) ? pending : null;
    if (sending === null && !due) continue;
    if (sending !== null) {
      // Recorded first: if the answer is lost, the app may have it all the same.
      mine.trying = sending;
      await keep();
    }
    const got = sending === null ? await ask(address, { since: String(mine.revision) }) : await put(address, sending, mine.revision);
    if (got.offline) {
      if (!offline) notify("The publishing app can't be reached", `What you write is kept in ${mine.file}, and sent when the app answers.`);
      offline = true;
      continue;
    }
    if (offline) notify("The publishing app answers again", pending === null ? "Nothing was lost." : `${called} is being sent.`);
    offline = false;
    if (got.status === 404) {
      notify(`${called} isn't linked to the app any more`, `What you write in it now isn't sent. To go on, open it from the app again.${pending === null ? "" : ` ${stays}`}`);
      return "ended";
    }
    if ((got.status !== 200 && got.status !== 409) || typeof got.revision !== "number") {
      refused = sending;
      notify(`${called} wasn't sent`, got.error ?? `The app answered ${got.status}.`);
      continue;
    }
    const theirs = got.source ?? (got.revision === mine.revision ? mine.sent : null);
    if (sending !== null && got.status === 200) mine.sent = sending;
    else if (theirs === null || (theirs !== mine.sent && theirs !== mine.trying)) {
      notify(`${called} was changed from another computer`, `It isn't linked from here any more. ${stays} To go on with the other text, open it from the app again.`);
      return "changed elsewhere";
    } else mine.sent = theirs;
    mine.revision = got.revision;
    await keep();
    if (pending === mine.sent) pending = null;
  }
}

async function main() {
  /** @param {string} title @param {string} text */
  const notify = (title, text) => {
    console.error(`${title}. ${text}`);
    spawn("notify-send", ["--app-name=Publishing app", "--icon=accessories-text-editor", title, text], { stdio: "ignore" }).on("error", () => {});
  };
  try {
    const config = JSON.parse((await read(CONFIG)) ?? "null");
    if (!config) throw new Error(`${CONFIG} is missing. Install this again.`);
    const launch = (/** @type {string} */ file) => {
      const [command, ...args] = config.command;
      const failed = () => notify(`${command} can't be started`, `The text is in ${file}. Open it in any editor: what you save there is sent.`);
      spawn(command, [...args, file], { detached: true, stdio: "ignore" }).on("error", failed).unref();
    };
    await edit(process.argv[2] ?? "", config, { launch, notify });
  } catch (error) {
    notify("The text can't be opened", /** @type {Error} */ (error).message);
    process.exitCode = 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
