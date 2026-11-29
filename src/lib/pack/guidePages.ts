// The study guide in pages, one per section, for the overlay: finding words
// in it, and the place that explains an exercise.

import type { GuideSection } from './markdown';
import type { CoverageFile, Exercise } from './schema';

/** Its sections. What comes before the first one is the title; a guide without sections is one page. */
export function pagesOf(sections: GuideSection[]): GuideSection[] {
  const pages = sections.filter((s) => s.id);
  return pages.length > 0 ? pages : sections;
}

// ------------------------------------------------------------------- searching

/** What is found as one thing: a paragraph, a list item, a table row, a heading. */
const BLOCKS = 'h2, h3, h4, h5, .g-title, p, li, tr';

export type Block = { el: Element; text: string };

/** The blocks of a rendered page that have a text of their own, in order. */
export function blocksIn(page: ParentNode): Block[] {
  return [...page.querySelectorAll(BLOCKS)].flatMap((el) => {
    // A list item can have a list in it, whose items are blocks themselves.
    const own = el.cloneNode(true) as Element;
    own.querySelectorAll(BLOCKS).forEach((inner) => inner.remove());
    const cells = el.matches('tr') ? [...own.querySelectorAll('th, td')] : [own];
    const text = cells.map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' · ');
    return text ? [{ el, text }] : [];
  });
}

/** A page's blocks as text. Its HTML is the renderer's, and nothing in a template runs or loads. */
export function textBlocks(html: string): string[] {
  const template = document.createElement('template');
  template.innerHTML = html;
  return blocksIn(template.content).map((b) => b.text);
}

export type SearchPage = { id: string; title: string; blocks: string[] };
export type Hit = {
  page: string;
  title: string;
  /** Its place among the page's blocks. */
  block: number;
  /** What it says, the words found marked. */
  parts: { text: string; found: boolean }[];
};

const MAX_HITS = 40;
/** How much of a block is shown before and after the first word found. */
const BEFORE = 40;
const AFTER = 120;

/** Blocks with all words of `query`: those with the words side by side first, then in the guide's order. */
export function findInGuide(pages: SearchPage[], query: string): Hit[] {
  const phrase = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (phrase.length < 2) return [];
  const words = [...new Set(phrase.split(' '))];
  const anyWord = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'giu');
  const together: Hit[] = [];
  const apart: Hit[] = [];
  for (const { id, title, blocks } of pages) {
    blocks.forEach((text, block) => {
      const lower = text.toLowerCase();
      if (!words.every((w) => lower.includes(w))) return;
      const first = lower.includes(phrase) ? lower.indexOf(phrase) : Math.min(...words.map((w) => lower.indexOf(w)));
      const from = first > BEFORE ? text.indexOf(' ', first - BEFORE) + 1 : 0;
      const cut = text.slice(from, first + AFTER);
      const shown = `${from > 0 ? '…' : ''}${cut}${from + cut.length < text.length ? '…' : ''}`;
      // Split with a group: every second part is a word found.
      const parts = shown.split(anyWord).map((part, i) => ({ text: part, found: i % 2 === 1 }));
      (lower.includes(phrase) ? together : apart).push({ page: id, title, block, parts: parts.filter((p) => p.text) });
    });
  }
  return [...together, ...apart].slice(0, MAX_HITS);
}

// ------------------------------------------------------ what explains an exercise

export type Place = {
  /** The section's id. */
  page: string;
  title: string;
  /** In that section, without "#"; its own id for its start. */
  anchor: string;
};

/**
 * The part of the guide that explains an exercise, by coverage.json. An
 * objective says what the exercise is for, so it counts first. A term only
 * comes up in it, and one that many exercises have says little about each.
 * null when nothing says where.
 */
export function explainedIn(
  coverage: CoverageFile | null,
  pages: GuideSection[],
  ex: Pick<Exercise, 'id' | 'objectives'>,
): Place | null {
  if (!coverage) return null;
  const votes = new Map<string, number>();
  const vote = (anchor: string, weight: number) => votes.set(anchor, (votes.get(anchor) ?? 0) + weight);
  for (const o of coverage.objectives) {
    const listed = o.exercises.includes(ex.id) || ex.objectives.includes(o.id);
    const places = new Set(o.guide);
    if (listed) for (const anchor of places) vote(anchor, 4 / places.size);
  }
  for (const t of coverage.terms) if (t.guide && t.exercises.includes(ex.id)) vote(t.guide, 1 / t.exercises.length);

  let best: (Place & { votes: number }) | null = null;
  for (const page of pages) {
    const here = page.anchors.filter((a) => votes.has(a));
    const sum = here.reduce((n, a) => n + votes.get(a)!, 0);
    if (here.length === 0 || (best && sum <= best.votes)) continue;
    const top = here.reduce((a, b) => (votes.get(b)! > votes.get(a)! ? b : a));
    best = { page: page.id, title: page.title, anchor: top.slice(1), votes: sum };
  }
  return best && { page: best.page, title: best.title, anchor: best.anchor };
}
