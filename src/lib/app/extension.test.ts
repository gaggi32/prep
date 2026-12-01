import { describe, expect, it } from 'vitest';

import { currentBrowser, stageOf, type Connection, type Extension } from './extension';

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
    expect(stageOf('chrome', ext(), connection())).toBe('connected');
    for (const missing of [
      { pairings: [] },
      { pairings: [{ ...pairing, testedAt: null }] },
      { helper: false },
      { listening: false },
    ]) {
      expect(stageOf('chrome', ext(), connection(missing))).toBe('add');
    }
    // The extension can be from somewhere else than Prep's folder.
    expect(stageOf('chrome', ext({ version: null }), connection())).toBe('connected');
  });

  it('begins with a browser that is there and set up', () => {
    expect(stageOf(null, ext(), connection())).toBe('choose');
    expect(stageOf('edge', ext(), connection({ edge: 'ours' }))).toBe('choose');
    for (const entry of ['missing', 'other'] as const) {
      expect(stageOf('chrome', ext(), connection({ chrome: entry }))).toBe('choose');
    }
  });

  it('goes on with the chosen browser, or one that is set up', () => {
    expect(currentBrowser('edge', connection())).toBe('edge');
    expect(currentBrowser(null, connection())).toBe('chrome');
    expect(currentBrowser(null, connection({ chrome: 'missing' }))).toBe(null);
  });
});
