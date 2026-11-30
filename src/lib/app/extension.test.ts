import { describe, expect, it } from 'vitest';

import { nextStep, progress, type Connection, type Extension } from './extension';

const ext = (folder: Partial<Extension['folder']> = {}): Extension => ({
  chrome: { installed: true, managed: false },
  edge: { installed: false, managed: false },
  brave: { installed: false, managed: false },
  vivaldi: { installed: false, managed: false },
  opera: { installed: false, managed: false },
  chromium: { installed: false, managed: false },
  folder: { version: '0.1.0', previous: null, broken: false, ...folder },
  available: true,
});
const pairing = { id: 'a', extension: 'x', at: 1, version: '0.1.0', seenAt: 2 };
const connection = (changes: Partial<Connection> = {}): Connection => ({
  chrome: 'ours',
  edge: 'missing',
  brave: 'missing',
  vivaldi: 'missing',
  opera: 'missing',
  chromium: 'missing',
  helper: true,
  listening: true,
  pairings: [{ ...pairing, testedAt: 3 }],
  ...changes,
});

describe('the setup guide', () => {
  it('is connected only after the test file has arrived', () => {
    expect(progress('chrome', ext(), connection(), false).connect).toBe('done');
    for (const missing of [
      { pairings: [] },
      { pairings: [{ ...pairing, testedAt: null }] },
      { chrome: 'other' as const },
      { helper: false },
      { listening: false },
    ]) {
      expect(progress('chrome', ext(), connection(missing), true).connect).toBe('todo');
    }
  });

  it('takes the user’s word for what it can’t see, but marks that', () => {
    const not = connection({ pairings: [] });
    expect(progress('chrome', ext(), not, true).install).toBe('said');
    expect(progress('chrome', ext(), not, false).install).toBe('todo');
    // From somewhere else than Prep's folder.
    expect(progress('chrome', ext({ version: null }), not, true).install).toBe('said');
    expect(progress('chrome', ext({ broken: true }), not, true).install).toBe('todo');
    // Connecting proves it, also for one from the store.
    expect(progress('chrome', ext({ version: null }), connection(), false).install).toBe('done');
  });

  it('goes on at the first step that needs something', () => {
    const not = connection({ chrome: 'missing', pairings: [] });
    expect(nextStep(progress(null, ext(), not, false))).toBe('browser');
    expect(nextStep(progress('edge', ext(), not, true))).toBe('browser');
    expect(nextStep(progress('chrome', ext(), not, false))).toBe('install');
    expect(nextStep(progress('chrome', ext(), not, true))).toBe('connect');
    expect(nextStep(progress('chrome', ext(), connection(), false))).toBe('finish');
  });
});
