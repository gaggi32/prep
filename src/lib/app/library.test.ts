import { describe, expect, it } from 'vitest';

import { groupPacks, sortPacks } from './library';

const pack = (title: string, subject: string, usedAt = '') => ({ title, subject, usedAt });
const titles = (packs: { title: string }[]) => packs.map((p) => p.title);

describe('sorting the library', () => {
  const packs = [pack('b', '', '2026-11-02T10:00:00Z'), pack('Ä 10', '', '2026-11-03T10:00:00.5Z'), pack('ä 9', '', '2026-11-01')];

  it('keeps the order by exam, and sorts by use and by name', () => {
    expect(titles(sortPacks(packs, 'exam'))).toEqual(['b', 'Ä 10', 'ä 9']);
    expect(titles(sortPacks(packs, 'recent'))).toEqual(['Ä 10', 'b', 'ä 9']);
    expect(titles(sortPacks(packs, 'name'))).toEqual(['ä 9', 'Ä 10', 'b']);
    expect(titles(packs)).toEqual(['b', 'Ä 10', 'ä 9']);
  });
});

describe('grouping the library', () => {
  const packs = [pack('1', ''), pack('2', 'W&G'), pack('3', 'Englisch'), pack('4', 'w&g ')];

  it('has the group of the first pack first, and those without a subject last', () => {
    const groups = groupPacks(packs, 'exam');
    expect(groups.map((g) => [g.subject, ...titles(g.packs)])).toEqual([['W&G', '2', '4'], ['Englisch', '3'], ['', '1']]);
  });

  it('sorts the subjects when it is by name', () => {
    expect(groupPacks(packs, 'name').map((g) => g.subject)).toEqual(['Englisch', 'W&G', '']);
  });
});
