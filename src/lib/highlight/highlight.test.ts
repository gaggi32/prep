import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it } from 'vitest';

import { useDb } from '@/lib/store/db';
import { addHighlight, colorHighlight, COLORS, listHighlights, removeHighlight } from '@/lib/store/highlights';
import { testDb } from '@/lib/store/testDb';

import { anchorText, findAnchor, makeAnchor, MAX_HIGHLIGHT } from './anchor';

const guide = 'Risiko\nDie Prämie ist fällig.\nHaftpflicht\nDie Prämie ist fällig.\nEnde';
const second = guide.lastIndexOf('Die Prämie');
const at = (text: string, from = 0) => {
  const start = guide.indexOf(text, from);
  return makeAnchor(guide, start, start + text.length)!;
};
const found = (all: string, anchor: ReturnType<typeof at>) => {
  const place = findAnchor(all, anchor);
  return place && [place[0], all.slice(...place)];
};

describe('a highlight', () => {
  it('has no blanks at its ends, and is not too short or long', () => {
    const anchor = makeAnchor(guide, 6, guide.indexOf('Haftpflicht'))!;
    expect(anchor).toMatchObject({ text: 'Die Prämie ist fällig.', start: 7, before: 'Risiko\n' });
    expect(makeAnchor(guide, 6, 7)).toBeNull();
    expect(makeAnchor(guide, 0, 1)).toBeNull();
    expect(makeAnchor('x'.repeat(MAX_HIGHLIGHT + 1), 0, MAX_HIGHLIGHT + 1)).toBeNull();
  });

  it('is found where it was, also when its text is there twice', () => {
    expect(found(guide, at('Die Prämie ist fällig.'))).toEqual([7, 'Die Prämie ist fällig.']);
    expect(found(guide, at('Die Prämie ist fällig.', second))).toEqual([second, 'Die Prämie ist fällig.']);
  });

  it('stays with its surroundings when the guide changes', () => {
    const anchor = at('Die Prämie ist fällig.', second);
    const longer = `Neues Kapitel, ziemlich lang.\n${guide}`;
    expect(found(longer, anchor)?.[0]).toBe(longer.lastIndexOf('Die Prämie'));
    // The other one is now where this one was, but it has other neighbours.
    const swapped = 'Haftpflicht\nDie Prämie ist fällig.\nEnde\nRisiko\nDie Prämie ist fällig.\nHaftpflicht';
    expect(found(swapped, anchor)?.[0]).toBe(12);
  });

  it('takes the nearest when nothing else tells them apart', () => {
    const all = 'ab ab ab ab';
    const anchor = { text: 'ab', before: '', after: '', start: 6 };
    expect(findAnchor(all, anchor)).toEqual([6, 8]);
  });

  it('is nowhere when its text is gone, rather than on other words', () => {
    expect(findAnchor('Etwas ganz anderes', at('Haftpflicht'))).toBeNull();
    expect(findAnchor(guide, { text: '', before: '', after: '', start: 0 })).toBeNull();
  });

  it('has lines where the guide has cells and paragraphs', () => {
    expect(anchorText({ text: 'Art\n  \n\nBeispiel  \n  x', before: '', after: '', start: 0 })).toBe('Art\nBeispiel\nx');
  });
});

describe('the saved highlights', () => {
  let raw: ReturnType<typeof testDb>['raw'];
  beforeEach(() => {
    const t = testDb();
    raw = t.raw;
    useDb(t);
    for (const id of ['p', 'q'])
      raw
        .prepare(
          `INSERT INTO packs (id, slug, dir_name, title, language, status, created_at, updated_at)
           VALUES (?, ?, ?, 'P', 'de-CH', 'ready', 'n', 'n')`,
        )
        .run(id, id, id);
  });

  it('are kept for their pack, with their colour', async () => {
    const anchor = at('Haftpflicht');
    const id = await addHighlight('p', 'green', anchor, []);
    await addHighlight('q', 'pink', anchor, []);
    expect(await listHighlights('p')).toEqual([{ id, color: 'green', anchor }]);
    await colorHighlight(id, 'yellow');
    expect((await listHighlights('p'))[0].color).toBe('yellow');
    await removeHighlight(id);
    expect(await listHighlights('p')).toEqual([]);
    expect(await listHighlights('q')).toHaveLength(1);
  });

  it('replace those they lie over, but none of another pack', async () => {
    const small = await addHighlight('p', 'green', at('Haftpflicht'), []);
    const other = await addHighlight('q', 'green', at('Haftpflicht'), []);
    const big = await addHighlight('p', 'pink', at('Haftpflicht\nDie Prämie'), [small, other]);
    expect((await listHighlights('p')).map((h) => h.id)).toEqual([big]);
    expect((await listHighlights('q')).map((h) => h.id)).toEqual([other]);
  });

  it('leave out what can’t be read, and don’t stop for an unknown colour', async () => {
    const add = raw.prepare(`INSERT INTO highlights (pack_id, color, anchor_json, at) VALUES ('p', ?, ?, 'n')`);
    for (const json of ['{', '{"v":2}', '{"v":1,"text":"","before":"","after":"","start":0}']) add.run('green', json);
    add.run('blue', '{"v":1,"text":"ab","before":"","after":"","start":0}');
    expect((await listHighlights('p')).map((h) => h.color)).toEqual([COLORS[0]]);
  });

  it('have a colour each in all four themes', () => {
    const tokens = readFileSync(new URL('../../styles/tokens.css', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../../styles/highlight.css', import.meta.url), 'utf8');
    for (const color of COLORS) {
      expect(tokens.split(`--pp-mark-${color}:`), color).toHaveLength(5);
      expect(css).toContain(`::highlight(pp-${color})`);
      expect(css).toContain(`.is-${color} {`);
    }
  });
});
