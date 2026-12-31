import { parse } from "yaml";

/** What a piece calls itself: its front matter's title, or its first heading. Null when it has neither yet. */
export function titleOf(source: string): string | null {
  const [, front = ""] = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source) ?? [];
  try {
    const title: unknown = front && (parse(front) as Record<string, unknown> | null)?.title;
    if (typeof title === "string" && title.trim()) return title.trim();
    if (typeof title === "number") return String(title);
  } catch {
    // Work in progress may have front matter that isn't valid yet.
  }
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
