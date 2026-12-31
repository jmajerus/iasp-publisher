/** Text that is HTML already. Everything else put into `html` is escaped. */
export class Html {
  constructor(readonly text: string) {}
}

type Part = Html | string | number | null | undefined | false | Part[];

// A carriage return is escaped too: a browser would read it as a line feed.
const escape = (text: string) => text.replace(/[&<>"'\r]/g, (c) => `&#${c.charCodeAt(0)};`);
const show = (part: Part): string =>
  part instanceof Html ? part.text : Array.isArray(part) ? part.map(show).join("") : part === null || part === undefined || part === false ? "" : escape(String(part));

export const html = (strings: TemplateStringsArray, ...parts: Part[]) => new Html(String.raw({ raw: strings }, ...parts.map(show)));
