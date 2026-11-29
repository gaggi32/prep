// Draws highlights over the guide without changing its HTML, which React and
// the Markdown renderer own: the browser colours ranges of text (the CSS
// Custom Highlight API; ::highlight() in highlight.css). A web view too old
// for it (macOS before 17.2) has no highlights.
//
// Such colours can't be animated. So a new highlight is first drawn as strips
// that run along its lines like a marker, and one that goes fades as strips.

import { motionLevel } from '@/lib/app/theme';
import { findAnchor, makeAnchor, type Anchor } from '@/lib/highlight/anchor';
import { COLORS, type Color, type Highlight as Saved } from '@/lib/store/highlights';

export const canHighlight = typeof Highlight !== 'undefined' && typeof CSS !== 'undefined' && 'highlights' in CSS;

/** The guide on the screen, if it is. */
export const guidePage = () => document.querySelector<HTMLElement>('.gd-page');

// --------------------------------------------------------------- text and ranges

/** How far into the text of `root` a place is. */
function offsetOf(root: Node, node: Node, offset: number): number {
  const range = document.createRange();
  range.setStart(root, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}

function textNodes(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found: Text[] = [];
  while (walker.nextNode()) found.push(walker.currentNode as Text);
  return found;
}

function rangeOf(root: Node, start: number, end: number): Range | null {
  const range = document.createRange();
  let at = 0;
  let begun = false;
  for (const node of textNodes(root)) {
    const next = at + node.length;
    if (!begun && start < next) {
      range.setStart(node, start - at);
      begun = true;
    }
    if (begun && end <= next) {
      range.setEnd(node, end - at);
      return range;
    }
    at = next;
  }
  return null;
}

/** A range in the guide as a highlight's anchor; null when it isn't all in it. */
export function anchorOf(range: Range): Anchor | null {
  const page = guidePage();
  if (!canHighlight || !page?.contains(range.startContainer) || !page.contains(range.endContainer)) return null;
  const start = offsetOf(page, range.startContainer, range.startOffset);
  return makeAnchor(page.textContent ?? '', start, start + range.toString().length);
}

/** The boxes of its text, line by line. A range's own also has whole paragraphs and tables. */
export function textBoxes(range: Range): DOMRect[] {
  const root = range.commonAncestorContainer;
  const nodes = root instanceof Text ? [root] : textNodes(root).filter((n) => range.intersectsNode(n));
  return nodes.flatMap((node) => {
    const part = document.createRange();
    part.setStart(node, node === range.startContainer ? range.startOffset : 0);
    part.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
    if (!part.toString().trim()) return [];
    return [...part.getClientRects()].filter((box) => box.width > 0);
  });
}

// ------------------------------------------------------------------ the highlights

/** Where each highlight is drawn, by its id. */
const drawn = new Map<number, { range: Range; color: Color }>();
/** Their strips are still running. */
const coming = new Set<number>();
/** The passage the next question is about. */
let asked: { range: Range; anchor: Anchor | null } | null = null;

const nameOf = (color: Color) => `pp-${color}`;

function colour(): void {
  if (!canHighlight) return;
  for (const color of COLORS) {
    const ranges = [...drawn].filter(([id, h]) => h.color === color && !coming.has(id)).map(([, h]) => h.range);
    CSS.highlights.set(nameOf(color), new Highlight(...ranges));
  }
  const passage = new Highlight(...(asked ? [asked.range] : []));
  // Over the highlight it may be in.
  passage.priority = 1;
  CSS.highlights.set('pp-asked', passage);
}

/** Strips over a text: run along its lines, or fade. Resolves when they are gone. */
async function strips(range: Range, color: Color, way: 'in' | 'out'): Promise<void> {
  if (motionLevel() === 'off') return;
  const boxes = textBoxes(range).filter((b) => b.bottom > 0 && b.top < window.innerHeight);
  if (boxes.length === 0) return;
  // On the page, so they scroll with it.
  const layer = document.createElement('div');
  layer.className = 'hl-strips';
  layer.setAttribute('aria-hidden', 'true');
  document.body.append(layer);
  const run = way === 'in' && motionLevel() === 'full';
  // However long the text is, it is all done in about the same time.
  const each = run ? Math.max(90, 320 / boxes.length) : 200;
  const step = run ? Math.min(each, 260 / boxes.length) : 0;
  const playing = boxes.map((box, i) => {
    const strip = document.createElement('div');
    strip.style.cssText =
      `left:${box.left + window.scrollX}px;top:${box.top + window.scrollY}px;` +
      `width:${box.width}px;height:${box.height}px;background:var(--pp-mark-${color})`;
    layer.append(strip);
    const frames = run
      ? [{ scale: '0 1' }, { scale: '1 1' }]
      : way === 'in'
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [{ opacity: 1 }, { opacity: 0 }];
    return strip.animate(frames, { duration: each, delay: i * step, easing: 'ease-out', fill: 'both' }).finished;
  });
  // A window that isn't drawn plays nothing.
  await Promise.race([Promise.allSettled(playing), new Promise((r) => window.setTimeout(r, 900))]);
  // Together with the colour under them, which the caller puts there next.
  queueMicrotask(() => layer.remove());
}

/**
 * Draws a pack's highlights over the guide in `page`. `animate` is off for
 * those that are just read. Returns those whose text is there.
 */
export function drawHighlights(page: HTMLElement, list: Saved[], animate: boolean): Set<number> {
  const before = new Map(drawn);
  const all = page.textContent ?? '';
  drawn.clear();
  for (const { id, color, anchor } of list) {
    const place = findAnchor(all, anchor);
    const range = place && rangeOf(page, ...place);
    if (range) drawn.set(id, { range, color });
  }
  if (asked?.anchor) {
    const place = findAnchor(all, asked.anchor);
    const range = place && rangeOf(page, ...place);
    if (range) asked = { ...asked, range };
  }
  if (animate) {
    for (const [id, { range, color }] of drawn) {
      if (before.has(id)) continue;
      coming.add(id);
      void strips(range, color, 'in').then(() => {
        coming.delete(id);
        colour();
      });
    }
    for (const [id, { range, color }] of before) {
      if (drawn.get(id)?.color !== color) void strips(range, color, 'out');
    }
  }
  colour();
  return new Set(drawn.keys());
}

/** The guide isn't on the screen any more. */
export function clearHighlights(): void {
  drawn.clear();
  colour();
}

export const highlightRange = (id: number): Range | null => drawn.get(id)?.range ?? null;

/** Highlights a new one from `anchor` would lie over completely. */
export function coveredBy(anchor: Anchor, list: Saved[]): number[] {
  const all = guidePage()?.textContent ?? '';
  const [start, end] = [anchor.start, anchor.start + anchor.text.length];
  return list
    .filter(({ anchor: a }) => {
      const place = findAnchor(all, a);
      return place && place[0] >= start && place[1] <= end;
    })
    .map((h) => h.id);
}

/** The highlight at a point of the window: the shortest, where they overlap. */
export function highlightAt(x: number, y: number): number | null {
  if (drawn.size === 0) return null;
  const hits = [...drawn].filter(([, { range }]) => {
    const { left, right, top, bottom } = range.getBoundingClientRect();
    if (x < left || x > right || y < top || y > bottom) return false;
    return textBoxes(range).some((b) => x >= b.left && x <= b.right && y >= b.top && y <= b.bottom);
  });
  hits.sort((a, b) => a[1].range.toString().length - b[1].range.toString().length);
  return hits[0]?.[0] ?? null;
}

/** Marks the passage the next question is about, until it is asked; null for none. */
export function markAsked(range: Range | null): void {
  if (!range && !asked) return;
  asked = range && { range: range.cloneRange(), anchor: anchorOf(range) };
  colour();
}
