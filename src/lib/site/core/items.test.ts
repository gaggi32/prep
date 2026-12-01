import { describe, expect, it } from 'vitest';

import { looksLikeFile, nameFromHeader, nameFromUrl, newItem, placeOf, safeName, totals, typeOf } from './items';

const TYPES = ['pdf', 'png', 'jpg', 'md', 'txt', 'docx'];
const item = (name: string, fields = {}) =>
  newItem({ kind: 'file', group: 'Week 1', title: name, url: `https://school.example/${name}`, ...fields });

describe('names and types', () => {
  it.each([
    ['Gears.pdf', 'pdf', 'Gears.pdf'],
    ['Gears', 'pdf', 'Gears.pdf'],
    ['Gears.PDF', 'pdf', 'Gears.pdf'],
    ['../../a:b?.md', 'md', 'a b.md'],
    ['  ', 'txt', 'Untitled.txt'],
    ['con', 'txt', '_con.txt'],
    ['report\u202efdp.exe', 'pdf', 'report fdp.exe.pdf'],
    ['x'.repeat(300), 'md', `${'x'.repeat(100)}.md`],
  ])('makes %.20s safe', (name, type, safe) => {
    expect(safeName(name, type)).toBe(safe);
  });

  it('reads the names servers give', () => {
    expect(nameFromHeader('attachment; filename="a b.pdf"')).toBe('a b.pdf');
    expect(nameFromHeader("attachment; filename=x.pdf; filename*=UTF-8''R%C3%A4der.pdf")).toBe('Räder.pdf');
    expect(nameFromHeader("attachment; filename*=UTF-8''%E0%A4%A; filename=x.pdf")).toBe('x.pdf');
    expect(nameFromHeader('attachment; filename="C:\\x\\..\\a.pdf"')).toBe('a.pdf');
    expect([nameFromHeader(null), nameFromHeader('inline')]).toEqual(['', '']);
    expect(nameFromUrl(new URL('https://a.example/x/R%C3%A4der.pdf?y=1'))).toBe('Räder.pdf');
  });

  it('finds the type', () => {
    expect(typeOf('application/pdf; charset=x', 'view.php', TYPES)).toBe('pdf');
    expect(typeOf('text/plain', 'a.md', TYPES)).toBe('md');
    expect(typeOf('application/octet-stream', 'a.DOCX', TYPES)).toBe('docx');
    expect(typeOf('text/html', 'a.pdf', TYPES)).toBe('html');
    expect([typeOf('', 'a.exe', TYPES), typeOf('', 'a', TYPES)]).toEqual(['exe', 'unknown']);
    const isFile = (path: string) => looksLikeFile(new URL(path, 'https://a.example'), TYPES);
    expect([isFile('/a.pdf?x=1'), isFile('/a.xlsx'), isFile('/a.php'), isFile('/a/')]).toEqual([true, true, false, false]);
  });
});

describe('the list', () => {
  const items = [
    item('b10.pdf', { size: 5 }),
    item('b2.pdf', { size: 9, group: 'Week 2' }),
    item('a.md', { kind: 'page', status: 'sent' }),
    item('b2.pdf', { group: 'Week 1' }),
  ];
  it('keeps the order things were found in', () => {
    const now = Date.UTC(2100, 0, 1);
    const places = Array.from({ length: 1000 }, (_, i) => placeOf(now, i));
    expect(new Set(places).size).toBe(1000);
    expect([...places].sort((a, b) => a - b)).toEqual(places);
    expect(placeOf(now + 1, 0)).toBeGreaterThan(places.at(-1)!);
    expect(Number.isSafeInteger(places.at(-1))).toBe(true);
  });

  it('is counted', () => {
    expect(totals(items)).toEqual({ count: 4, size: 14, unknown: 2 });
    expect(new Set(items.flatMap((i) => [i.id, i.transfer])).size).toBe(8);
  });
});
