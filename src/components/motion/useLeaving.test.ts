import { describe, expect, it, vi } from 'vitest';

import { withLeaving, type Shown } from './useLeaving';

vi.mock('@/lib/app/theme', () => ({ motionLevel: () => 'full' }));

const still = (text: string): Shown<string>[] => [...text].map((item) => ({ key: item, item, state: 'still' }));
const marks = { in: '+', still: '', out: '-' };
const after = (before: Shown<string>[], now: string) =>
  withLeaving(before, [...now], (item) => item)
    .map((s) => marks[s.state] + s.key)
    .join(' ');

describe('a list with items that leave', () => {
  it('keeps them in their place', () => {
    expect(after(still('abc'), 'ac')).toBe('a -b c');
    expect(after(still('abc'), 'bc')).toBe('-a b c');
    expect(after(still('abc'), 'a')).toBe('a -b -c');
    expect(after(still('abc'), '')).toBe('-a -b -c');
  });

  it('lets others come meanwhile, and one come back', () => {
    const leaving = withLeaving(still('abc'), ['a', 'c'], (item) => item);
    expect(after(leaving, 'acd')).toBe('a -b c +d');
    expect(after(leaving, 'abc')).toBe('a +b c');
  });
});
