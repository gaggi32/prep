import { describe, expect, it } from 'vitest';

import { assemble, batches, blocks, MAX_DOCUMENT, passages, withContext, words, type Source } from './condense';

const page = (id: string, text: string): Source => ({ id, title: `Page ${id}`, url: `https://school.example/${id}`, text });
const NOTICE = 'This course is made by the invented bicycle school, and everything in it may be used in class.';

describe('splitting a page', () => {
  it('keeps code, formulas, tables and lists whole', () => {
    const code = '```js\na\n\n# not a heading\n~~~\nb\n```';
    const formula = '$$\nv = n\n\n\\cdot U\n$$';
    const table = '| a | b |\n| --- | --- |\n| 1 | 2 |';
    const list = '- one\n- two\n   - three';
    expect(blocks(`# Title\nText\n\n${code}\n${formula}\n\n\n${table}\n\n${list}`)).toEqual(['# Title', 'Text', code, formula, table, list]);
  });

  it('loses nothing when a fence never ends, or is longer', () => {
    expect(blocks('a\n\n```\nb\n\nc')).toEqual(['a', '```\nb\n\nc']);
    expect(blocks('````\n```\n\nx\n````\n\ny')).toEqual(['````\n```\n\nx\n````', 'y']);
    expect(blocks(' \n\n')).toEqual([]);
  });

  it('splits a long list only between its outermost items', () => {
    const items = Array.from({ length: 30 }, (_, i) => `- item ${i} ${'x'.repeat(80)}\n   - below ${i}`);
    const parts = blocks(items.join('\n'));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('\n')).toBe(items.join('\n'));
    expect(parts.every((p) => p.startsWith('- item'))).toBe(true);
  });
});

describe('what is there again', () => {
  it('is left out, but the first is always kept', () => {
    const { passages: all, repeated } = passages([page('a', `${NOTICE}\n\nGears`), page('b', `Brakes\n\n${NOTICE.toUpperCase()}`)]);
    expect(all.map((p) => p.text)).toEqual([NOTICE, 'Gears', 'Brakes']);
    expect([repeated, all.map((p) => p.n)]).toEqual([1, [1, 2, 3]]);
  });

  it('is kept when it is short, as it can mean something else there', () => {
    const { passages: all } = passages([page('a', 'Is it round?\n\nAnswer: yes'), page('b', 'Is it fast?\n\nAnswer: yes')]);
    expect(all.filter((p) => p.text === 'Answer: yes')).toHaveLength(2);
  });

  it('is left out on many pages, also when it is short, and kept twice on one', () => {
    const pages = ['a', 'b', 'c', 'd', 'e'].map((id) => page(id, `Back to the start\n\nText ${id}`));
    expect(passages(pages).passages.filter((p) => p.text.startsWith('Back'))).toHaveLength(1);
    expect(passages([page('a', `${NOTICE}\n\nx\n\n${NOTICE}`)]).repeated).toBe(0);
  });
});

describe('what is kept', () => {
  const all = passages([
    page('a', '# Bikes\n\nIntro\n\n## Gears\n\nThe types are:\n\n- low\n- high\n\nMore\n\n## Brakes\n\nStop'),
    page('b', 'Ends with:\n\n# Other\n\nText'),
  ]).passages;
  const n = (text: string) => all.find((p) => p.text.startsWith(text))!.n;
  const kept = (...texts: string[]) => [...withContext(all, new Set(texts.map(n)))].sort((x, y) => x - y).map((i) => all[i - 1]!.text.split('\n')[0]);

  it('has its headings, and what introduces it', () => {
    expect(kept('- low')).toEqual(['# Bikes', '## Gears', 'The types are:', '- low']);
    expect(kept('The types')).toEqual(['# Bikes', '## Gears', 'The types are:', '- low']);
    expect(kept('Stop')).toEqual(['# Bikes', '## Brakes', 'Stop']);
  });

  it('is never only a heading, and nothing goes over a heading or page', () => {
    expect(kept('# Bikes', '## Gears')).toEqual([]);
    expect(kept('Ends with')).toEqual(['Ends with:']);
    expect([...withContext(all, new Set([0, 999, -1]))]).toEqual([]);
  });
});

describe('the document', () => {
  const sources = [page('a', '# Page a\n\nSee [gears](https://school.example/x?sesskey=secret).\n\nMenu'), page('b', '## Brakes\n\nStop **now**')];
  const { passages: all } = passages(sources);
  const keep = new Set(all.filter((p) => p.text !== 'Menu').map((p) => p.n));

  it('has the pages in order, word for word, with their sources', () => {
    const [document, ...more] = assemble('Velo\n# x', sources, all, keep, ['b']);
    expect(more).toEqual([]);
    expect(document!.sources).toEqual(['b', 'a']);
    expect(document!.text).toBe(
      '# Velo x\n\n## Page b\n\nSource: <https://school.example/b>\n\n#### Brakes\n\nStop **now**\n' +
        '\n## Page a\n\nSource: <https://school.example/a>\n\nSee gears.\n',
    );
    // Not the titles and links that were added, so never more than there was.
    expect(words(sources, all, keep)).toEqual({ before: 10, after: 9 });
    expect(words(sources, all, new Set(all.map((p) => p.n)))).toEqual({ before: 10, after: 10 });
    expect(words([sources[1]!], all, keep)).toEqual({ before: 4, after: 4 });
  });

  it('is none when nothing is kept', () => {
    expect(assemble('Velo', sources, all, new Set(), [])).toEqual([]);
  });

  it('is only split when it is too long, between pages', () => {
    const long = Array.from({ length: 5 }, (_, i) => page(`${i}`, `${i} `.repeat(MAX_DOCUMENT / 5)));
    const made = passages(long).passages;
    const documents = assemble('Velo', long, made, new Set(made.map((p) => p.n)), []);
    expect(documents.flatMap((d) => d.sources)).toEqual(['0', '1', '2', '3', '4']);
    expect(documents.length).toBe(3);
  });
});

describe('questions about passages', () => {
  it('have all of them once, and pages whole where they can be', () => {
    const { passages: all } = passages([page('a', 'aaaa\n\naaab'), page('b', 'bbbb\n\nbbbc'), page('c', 'cccccccc\n\ncccccccd')]);
    const parts = batches(all, 12);
    expect(parts.flat()).toEqual(all);
    expect(parts.map((part) => part.map((p) => p.text))).toEqual([['aaaa', 'aaab'], ['bbbb', 'bbbc'], ['cccccccc'], ['cccccccd']]);
  });
});
