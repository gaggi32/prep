import { describe, expect, it } from 'vitest';

import { folderIn, groupPacks, libraryHref, setShownFolder, sortPacks, withFolder } from './library';
import { edgeScroll, isOutside } from './packDrag';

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

describe('folders in links', () => {
  it('are read as they are written, and nothing else is', () => {
    const read = (href: string) => folderIn(new URLSearchParams(href.split('?')[1]));
    expect(read(withFolder('/packs/new', 12))).toBe(12);
    expect(withFolder('/packs', null)).toBe('/packs');
    for (const bad of ['/packs', '/packs?folder=', '/packs?folder=-1', '/packs?folder=1.5', '/packs?folder=x']) {
      expect(read(bad)).toBeNull();
    }
  });

  it('lead back to the folder shown last', () => {
    setShownFolder(3);
    expect(libraryHref()).toBe('/packs?folder=3');
    setShownFolder(null);
    expect(libraryHref()).toBe('/packs');
  });
});

describe('dragging a pack to the edge', () => {
  it('scrolls faster the closer it is, and not in the middle', () => {
    expect(edgeScroll(400, 800)).toBe(0);
    expect(edgeScroll(35, 800)).toBe(-8);
    expect(edgeScroll(-200, 800)).toBe(-16);
    expect(edgeScroll(800, 800)).toBe(16);
  });
});

describe('isOutside', () => {
  it('starts a little over the edge, and above the title bar', () => {
    const at = (x: number, y: number) => isOutside(x, y, 1000, 800);
    expect([at(0, 0), at(500, 400), at(-8, 400), at(1007, 400), at(500, 807), at(500, -40)]).not.toContain(true);
    expect([at(-9, 400), at(1008, 400), at(500, 808), at(500, -41)]).not.toContain(false);
  });
});
