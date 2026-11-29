// Where a highlight is in the study guide. Claude can rewrite the guide, so a
// position alone would end up on other words: a highlight has its own text
// and some of what is around it, and is looked for by those. Pure.

/** In the guide's text as it is on the screen, without Markdown. */
export type Anchor = {
  text: string;
  before: string;
  after: string;
  /** Where it was, to choose between places that look the same. */
  start: number;
};

const AROUND = 40;
/** Longer than any section needs; the whole guide would mark nothing. */
export const MAX_HIGHLIGHT = 6000;

/** The part from `start` to `end` without the blanks at its ends; null when it can't be one. */
export function makeAnchor(all: string, start: number, end: number): Anchor | null {
  const part = all.slice(start, end);
  const text = part.trim();
  if (text.length < 2 || text.length > MAX_HIGHLIGHT) return null;
  const from = start + part.indexOf(text);
  const to = from + text.length;
  return { text, before: all.slice(Math.max(0, from - AROUND), from), after: all.slice(to, to + AROUND), start: from };
}

/** How many characters are the same, from the end of both or from their start. */
function same(a: string, b: string, fromEnd: boolean): number {
  let n = 0;
  while (n < a.length && n < b.length && (fromEnd ? a.at(-1 - n) === b.at(-1 - n) : a[n] === b[n])) n++;
  return n;
}

/** Where it is now, as [start, end]; null when its text isn't there any more. */
export function findAnchor(all: string, anchor: Anchor): [number, number] | null {
  const { text, before, after, start } = anchor;
  if (!text) return null;
  let best: { at: number; score: number } | null = null;
  for (let at = all.indexOf(text); at !== -1; at = all.indexOf(text, at + 1)) {
    const score =
      same(before, all.slice(Math.max(0, at - AROUND), at), true) +
      same(after, all.slice(at + text.length, at + text.length + AROUND), false);
    const closer = best && score === best.score && Math.abs(at - start) < Math.abs(best.at - start);
    if (!best || score > best.score || closer) best = { at, score };
  }
  return best && [best.at, best.at + text.length];
}

/** For a list or a question: table cells and paragraphs are on lines of their own. */
export const anchorText = (anchor: Anchor): string => anchor.text.replace(/[^\S\n]*\n\s*/g, '\n');
