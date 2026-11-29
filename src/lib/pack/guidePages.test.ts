// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { blocksIn, explainedIn, findInGuide, pagesOf, textBlocks, type SearchPage } from './guidePages';
import { renderGuide } from './markdown';
import { coverageSchema, exercisesSchema } from './schema';

const read = (file: string) => readFileSync(`fixtures/bicycles/out/${file}`, 'utf8');
const pages = pagesOf(renderGuide(read('guide.md'), 'de-CH'));
const coverage = coverageSchema.parse(JSON.parse(read('coverage.json')));
const exercises = exercisesSchema.parse(JSON.parse(read('exercises.json'))).sections.flatMap((s) => s.exercises);
const texts: SearchPage[] = pages.map((p) => ({ id: p.id, title: p.title, blocks: textBlocks(p.html) }));

describe('the pages of a guide', () => {
  it('are its sections, or all of it when there are none', () => {
    expect(pages.length).toBe(6);
    expect(pages.every((p) => p.id)).toBe(true);
    expect(pagesOf(renderGuide('# T\n\nNur Text', 'de-CH'))).toHaveLength(1);
    expect(pagesOf(renderGuide('', 'de-CH'))).toEqual([]);
  });

  it('have blocks with their own text, and rows with their cells', () => {
    const html = renderGuide('## A\n- eins\n  - zwei\n\n| x | y |\n|---|---|\n| 1 | 2 |\n\n::: box Titel\nText\n:::', 'de-CH')[0].html;
    expect(textBlocks(html)).toEqual(['A', 'eins', 'zwei', 'x · y', '1 · 2', 'Titel', 'Text']);
  });

  it('have the same blocks as text and on the screen, so a hit leads to its place', () => {
    for (const page of pages) {
      const article = document.createElement('article');
      article.innerHTML = page.html;
      expect(blocksIn(article).map((b) => b.text)).toEqual(textBlocks(page.html));
    }
  });
});

describe('searching a guide', () => {
  it('finds words anywhere in it, whatever their case, and marks them', () => {
    const hits = findInGuide(texts, 'ENTFALTUNG');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.page === '4-schaltung-und-tempo')).toBe(true);
    for (const hit of hits) {
      const block = texts.find((t) => t.id === hit.page)!.blocks[hit.block];
      expect(block.toLowerCase()).toContain('entfaltung');
      expect(hit.parts.filter((p) => p.found).every((p) => p.text.toLowerCase() === 'entfaltung')).toBe(true);
      expect(hit.parts.some((p) => p.found)).toBe(true);
    }
  });

  const one = (...blocks: string[]): SearchPage[] => [{ id: 'a', title: 'A', blocks }];

  it('needs all words, and puts them side by side first', () => {
    const found = findInGuide(one('rot und blau', 'nur rot', 'blau rot', 'Rot  blau'.replace('  ', ' ')), ' rot   blau ');
    expect(found.map((h) => h.block)).toEqual([3, 0, 2]);
  });

  it('takes signs as they are, and nothing too short', () => {
    expect(findInGuide(one('100 % (max.)', 'maxi'), '(max.)').map((h) => h.block)).toEqual([0]);
    expect(findInGuide(one('a.b', 'axb'), 'a.b')).toHaveLength(1);
    for (const none of ['', ' ', 'a', '.*']) expect(findInGuide(one('a b c'), none), none).toEqual([]);
  });

  it('shows the part of a long text with the word, and not too many', () => {
    const long = `${'Anfang '.repeat(30)}Treffer ${'Ende '.repeat(60)}`;
    const [hit] = findInGuide(one(long), 'treffer');
    const text = hit.parts.map((p) => p.text).join('');
    expect(text).toMatch(/^…Anfang .*Treffer Ende .*…$/);
    expect(text.length).toBeLessThan(200);
    expect(hit.parts.filter((p) => p.found).map((p) => p.text)).toEqual(['Treffer']);
    expect(findInGuide(one(...Array.from({ length: 100 }, () => 'wort')), 'wort')).toHaveLength(40);
  });
});

describe('what explains an exercise', () => {
  const place = (id: string) => explainedIn(coverage, pages, exercises.find((ex) => ex.id === id)!);

  it('is a section of the guide, and a place in it', () => {
    expect(place('D1')).toEqual({ page: '4-schaltung-und-tempo', title: '4 Schaltung und Tempo', anchor: '4-schaltung-und-tempo' });
    for (const ex of exercises) {
      const found = explainedIn(coverage, pages, ex);
      if (found) expect(pages.find((p) => p.id === found.page)?.anchors, ex.id).toContain(`#${found.anchor}`);
    }
  });

  it('goes by what an exercise is for, before the terms in it', () => {
    // As many or more of their terms are in another section.
    expect([place('B2'), place('E2')].map((p) => p?.title[0])).toEqual(['2', '5']);
  });

  it('is nothing when the pack doesn’t say where', () => {
    expect(place('A2')).toBeNull();
    expect(explainedIn(null, pages, exercises[0])).toBeNull();
    const gone = { ...coverage, objectives: [{ id: 'LZ1', text: 'x', guide: ['#weg'], exercises: ['A1'] }], terms: [] };
    expect(explainedIn(gone, pages, { id: 'A1', objectives: [] })).toBeNull();
  });
});
