import { describe, expect, it } from 'vitest';

import { roomLeft, siteOf } from './browser';
import { formatSize } from './format';

describe('web imports', () => {
  it('counts what is already in New pack', () => {
    expect(roomLeft(40, 0, 40)).toBe(0);
    expect(roomLeft(40, 38, 5)).toBe(-3);
  });

  it('shows how much fits', () => {
    expect(formatSize(2 * 1024 ** 3)).toBe('2.0 GB');
    expect(formatSize(1024 ** 3 - 1)).toBe('1.0 GB');
    expect(formatSize(100 * 1024 ** 2)).toBe('100.0 MB');
  });

  it('shows the site of a source, if there is one', () => {
    expect(siteOf('https://school.example/course?id=1')).toBe('school.example');
    expect(siteOf('')).toBe('');
  });
});
