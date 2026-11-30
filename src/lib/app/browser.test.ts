import { describe, expect, it } from 'vitest';

import { roomLeft, siteOf } from './browser';

describe('web imports', () => {
  it('counts what is already in New pack', () => {
    expect(roomLeft(40, 0, 40)).toBe(0);
    expect(roomLeft(40, 38, 5)).toBe(-3);
  });

  it('shows the site of a source, if there is one', () => {
    expect(siteOf('https://school.example/course?id=1')).toBe('school.example');
    expect(siteOf('')).toBe('');
  });
});
