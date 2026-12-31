export interface Change {
  old_text: string;
  new_text: string;
}

export interface ChangeProblem {
  /** Which change, counted from 0. */
  index: number;
  problem: "empty" | "missing" | "repeated" | "overlaps";
}

/**
 * The source with every change applied together, or what is wrong with them. Each `old_text` has to be in the source
 * exactly once, and is looked for in the source as given, never in the result of another change.
 */
export function applyChanges(source: string, changes: Change[]): { source: string } | { problems: ChangeProblem[] } {
  const problems: ChangeProblem[] = [];
  const places: { index: number; start: number; end: number; text: string }[] = [];
  for (const [index, { old_text, new_text }] of changes.entries()) {
    const start = source.indexOf(old_text);
    if (!old_text) problems.push({ index, problem: "empty" });
    else if (start === -1) problems.push({ index, problem: "missing" });
    else if (source.indexOf(old_text, start + 1) !== -1) problems.push({ index, problem: "repeated" });
    else places.push({ index, start, end: start + old_text.length, text: new_text });
  }
  places.sort((a, b) => a.start - b.start);
  let out = "";
  let from = 0;
  for (const { index, start, end, text } of places) {
    if (start < from) problems.push({ index, problem: "overlaps" });
    out += source.slice(from, start) + text;
    from = Math.max(from, end);
  }
  return problems.length ? { problems: problems.sort((a, b) => a.index - b.index) } : { source: out + source.slice(from) };
}
