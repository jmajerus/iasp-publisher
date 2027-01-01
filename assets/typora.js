// @ts-check
/**
 * On the page for editing a piece: opens its source in Typora on this computer, and then follows what is saved there.
 * tools/iasp-edit.mjs, which the `iasp-edit:` link starts, carries the text. Saving a version stays the form's work.
 */

const EVERY_MS = 1000;
/** How long the editor may take to start before the page says that nothing answered. */
const START_MS = 20_000;

export function start() {
  const form = /** @type {HTMLFormElement | null} */ (document.querySelector("form.edit"));
  const box = document.getElementById("typora");
  const preview = document.getElementById("preview");
  if (!form || !box || !preview) return;
  const field = (/** @type {string} */ name) => /** @type {HTMLInputElement} */ (form.elements.namedItem(name));
  const status = /** @type {HTMLElement} */ (box.querySelector("[role=status]"));
  const open = /** @type {HTMLButtonElement} */ (document.getElementById("open"));
  const here = /** @type {HTMLButtonElement} */ (document.getElementById("here"));
  const source = field("source");
  const named = /** @type {HTMLInputElement | null} */ (form.elements.namedItem("name")); // only for a new piece
  const working = field("working");
  const at = () => `/api/working/${working.value}`;
  let revision = 0;
  let opened = 0;

  const say = (/** @type {string} */ text) => {
    if (status.textContent !== text) status.textContent = text; // a screen reader says it again each time it is set
  };
  const follow = (/** @type {boolean} */ on) => {
    source.hidden = source.readOnly = on;
    if (named) named.readOnly = on;
    here.hidden = !on;
    if (on) /** @type {HTMLDetailsElement} */ (form.querySelector("details")).open = false; // to have the preview near
    open.textContent = on ? "Open in Typora again" : "Edit in Typora";
  };

  let asking = false;
  let again = false;
  /** Checks and previews the text as the form's own button does, and keeps the place where the person was reading. */
  const refresh = async () => {
    if (asking) return void (again = true);
    asking = true;
    try {
      const body = new URLSearchParams(/** @type {any} */ (new FormData(form)));
      body.set("do", "preview");
      const answer = new DOMParser().parseFromString(await (await fetch(location.href, { method: "POST", body })).text(), "text/html");
      const next = document.createElement("div");
      next.append(.../** @type {NodeListOf<Element>} */ (answer.querySelectorAll("#preview > *, main > .problem")));
      const frame = next.querySelector("iframe");
      const before = [...preview.children];
      const last = preview.querySelector("iframe");
      if (frame) {
        // Without scripts in it, all this allows is for this page to scroll it.
        frame.setAttribute("sandbox", "allow-same-origin");
        next.className = "coming";
        const loaded = new Promise((done) => frame.addEventListener("load", done, { once: true }));
        preview.append(next);
        await loaded;
        frame.contentWindow?.scrollTo(0, last?.contentWindow && last.contentDocument ? last.contentWindow.scrollY : 0);
        next.className = "";
      } else preview.append(next);
      for (const old of before) old.remove();
    } catch {
      // The app can't be reached, which the status says.
    }
    asking = false;
    if (again) {
      again = false;
      refresh();
    }
  };

  const poll = async () => {
    const id = working.value;
    if (!id) return;
    try {
      const res = await fetch(`${at()}?since=${revision}`);
      if (working.value !== id) return;
      if (res.status === 404) {
        working.value = "";
        follow(false);
        return say("This text was unlinked from Typora in another window. Here it is as it last arrived.");
      }
      if (!res.ok) throw new Error(String(res.status));
      const now = await res.json();
      revision = now.revision;
      if (typeof now.source === "string") {
        source.value = now.source;
        refresh();
      }
      const text = now.unsaved ? `This is your text as Typora saved it at ${new Date(now.changed_at).toLocaleTimeString([], { timeStyle: "short" })}. It isn't a version yet.` : "Each time you save in Typora (Ctrl+S), the text comes here.";
      if (now.linked) say(text);
      else if (Date.now() - opened < START_MS) say("Opening Typora…");
      else say(`${now.unsaved ? `${text} ` : ""}What you write in Typora isn't arriving from any computer now. If opening it again doesn't help, set this computer up: run “npm run typora:install” in a copy of iasp-publisher.`);
    } catch {
      say("The app can't be reached. What you write in Typora is kept in its file, and sent later.");
    }
  };
  const keepPolling = async () => {
    await poll();
    setTimeout(keepPolling, EVERY_MS);
  };

  const launch = () => {
    opened = Date.now();
    say("Opening Typora…");
    location.href = `iasp-edit:${location.origin}${at()}`;
  };
  open.addEventListener("click", async () => {
    if (working.value) return launch();
    if (named && !named.reportValidity()) return;
    const piece = named ? named.value : location.pathname.split("/")[2];
    try {
      const res = await fetch("/working", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ piece, base_version: field("base_version").value, source: source.value }) });
      const answer = await res.json();
      if (!res.ok) return say(answer.error);
      working.value = answer.id;
    } catch {
      return say("The app can't be reached.");
    }
    revision = 0;
    if (named) history.replaceState(null, "", `/new?name=${encodeURIComponent(piece)}`); // so that the page finds it after a reload
    follow(true);
    launch();
  });

  const ask = (/** @type {BeforeUnloadEvent} */ event) => event.preventDefault();
  here.addEventListener("click", async () => {
    try {
      const res = await fetch(at(), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(String(res.status));
    } catch {
      return say("The app can't be reached.");
    }
    working.value = "";
    follow(false);
    say("Typora isn't linked any more. The text is only in this form until you save it, and in the file on your computer.");
    addEventListener("beforeunload", ask);
  });
  form.addEventListener("submit", () => removeEventListener("beforeunload", ask));
  // The settings change the preview too.
  form.addEventListener("change", () => void (working.value && refresh()));

  box.hidden = false;
  if (working.value) follow(true);
  keepPolling();
}

if (typeof document !== "undefined") start();
