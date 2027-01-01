// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { start } from "../assets/typora.js";

const fetched = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const json = (status: number, body: object) => new Response(JSON.stringify(body), { status });
const input = (name: string) => document.querySelector<HTMLInputElement>(`[name=${name}]`)!;
const status = () => document.querySelector("[role=status]")!.textContent;
const text = { piece: "tides", revision: 2, changed_at: "2027-01-01T12:00:00Z", linked: true, unsaved: true };
/** What the app answers to the script's questions about the text. */
let answer: () => Response;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fetched);
  history.replaceState(null, "", "/pieces/tides/edit");
  answer = () => json(200, { ...text, source: "Two." });
  fetched.mockReset().mockImplementation(async (url, init) => (init?.method === "POST" ? new Response(`<main><div id="preview"><p>Seen: ${new URLSearchParams(init.body as URLSearchParams).get("source")}</p></div></main>`) : answer()));
  document.body.innerHTML = `<form class="edit"><input name="base_version" value="1-a"><input name="working" value="abc">
<div id="typora" hidden><p role="status"></p><button type="button" id="open">Edit in Typora</button><button type="button" id="here" hidden></button></div>
<textarea name="source">One.</textarea><details open></details></form><div id="preview"><p>Old.</p></div>`;
});

it("shows and previews what the editor saved", async () => {
  start();
  await vi.advanceTimersByTimeAsync(10);
  expect([input("source").value, input("source").hidden, document.getElementById("typora")!.hidden]).toEqual(["Two.", true, false]);
  expect(document.getElementById("preview")!.textContent).toBe("Seen: Two.");
  expect(status()).toContain("It isn't a version yet");
  answer = () => json(200, { ...text, revision: 3, source: "Three.", linked: false });
  await vi.advanceTimersByTimeAsync(1000);
  expect(fetched.mock.calls.filter(([url]) => url.startsWith("/api")).map(([url]) => url)).toEqual(["/api/working/abc?since=0", "/api/working/abc?since=2"]);
  expect(document.getElementById("preview")!.textContent).toBe("Seen: Three.");
  expect(status()).toContain("isn't arriving");
});

it("gives the text back to the form when the link has ended, and keeps it when the app is away", async () => {
  start();
  await vi.advanceTimersByTimeAsync(10);
  answer = () => json(500, {});
  await vi.advanceTimersByTimeAsync(1000);
  expect([status()?.includes("can't be reached"), input("working").value]).toEqual([true, "abc"]);
  answer = () => json(404, { error: "Gone." });
  await vi.advanceTimersByTimeAsync(1000);
  expect([input("working").value, input("source").value, input("source").hidden, input("source").readOnly]).toEqual(["", "Two.", false, false]);
});
