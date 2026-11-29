import { describe, expect, it } from 'vitest';

import { zoomKey, zoomTo, ZOOMS } from './zoom';

describe('zoom', () => {
  it('goes through its steps and stops at the ends', () => {
    expect(zoomTo(100, 'in')).toBe(110);
    expect(zoomTo(100, 'out')).toBe(90);
    expect(zoomTo(300, 'in')).toBe(300);
    expect(zoomTo(50, 'out')).toBe(50);
    expect(zoomTo(250, 'reset')).toBe(100);
    for (const z of ZOOMS.slice(0, -1)) expect(zoomTo(zoomTo(z, 'in'), 'out')).toBe(z);
  });

  it('goes to the nearest step from between two', () => {
    expect(zoomTo(137, 'in')).toBe(150);
    expect(zoomTo(137, 'out')).toBe(125);
  });

  it('listens to Ctrl or ⌘ with +, − and 0, and not to AltGr', () => {
    const key = (k: string, more = {}) =>
      zoomKey({ key: k, ctrlKey: true, metaKey: false, altKey: false, ...more });
    expect(['+', '=', '-', '0', 'a'].map((k) => key(k))).toEqual(['in', 'in', 'out', 'reset', null]);
    expect(key('+', { ctrlKey: false })).toBeNull();
    expect(key('+', { ctrlKey: false, metaKey: true })).toBe('in');
    expect(key('0', { altKey: true })).toBeNull();
  });
});
