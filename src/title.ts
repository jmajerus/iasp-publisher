import { parse } from "yaml";

const frontOf = (source: string): string => /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source)?.[1] ?? "";

/** The first of these in the front matter that has text. */
function fromFront(front: string, ...names: string[]): string | null {
  try {
    const data = parse(front) as Record<string, unknown> | null;
    for (const name of names) {
      const value = data?.[name];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (typeof value === "number") return String(value);
    }
  } catch {
    // Work in progress may have front matter that isn't valid yet.
  }
  return null;
}

/** What a piece says it is about, under the names that iasp-mcp takes a Ghost post's excerpt from. */
export const summaryOf = (source: string) => fromFront(frontOf(source), "summary", "description", "excerpt");

/** What a piece calls itself: its front matter's title, or its first heading. Null when it has neither yet. */
export function titleOf(source: string): string | null {
  const front = frontOf(source);
  const title = fromFront(front, "title");
  if (title) return title;
  let fence: string | null = null;
  for (const line of source.slice(front ? source.indexOf(front) + front.length : 0).split(/\r?\n/)) {
    const [, mark] = /^ {0,3}(`{3,}|~{3,})/.exec(line) ?? [];
    if (fence) {
      if (mark?.startsWith(fence)) fence = null;
    } else if (mark) fence = mark;
    else {
      const [, heading] = /^ {0,3}#[ \t]+(.+?)(?:[ \t]+#+)?(?:[ \t]*\{[^{}]*\})?[ \t]*$/.exec(line) ?? [];
      if (heading) return heading;
    }
  }
  return null;
}
