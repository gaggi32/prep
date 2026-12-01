// Lists whose items also go with an animation: one that is gone stays in its
// place, with data-state="out", until that is over. useFlip is for those that
// only move. Nothing that goes can be used any more: make it inert.

import { useEffect, useState } from 'react';

import { motionLevel } from '@/lib/app/theme';

export type Shown<T> = { key: string; item: T; state: 'in' | 'still' | 'out' };

/** A little longer than what it plays (tabs and rows: 240 ms at most). */
const OVER = 300;

/** What is shown after `before`, when there is `now`. */
export function withLeaving<T>(before: Shown<T>[], now: T[], keyOf: (item: T) => string): Shown<T>[] {
  const old = new Map(before.map((s) => [s.key, s]));
  const next: Shown<T>[] = now.map((item) => {
    const key = keyOf(item);
    const was = old.get(key);
    return { key, item, state: !was || was.state === 'out' ? 'in' : was.state };
  });
  const there = new Set(next.map((s) => s.key));
  before.forEach((s, i) => {
    if (there.has(s.key)) return;
    // After the one it was after, which may be leaving too.
    const at = i === 0 ? 0 : next.findIndex((n) => n.key === before[i - 1].key) + 1;
    next.splice(at, 0, { ...s, state: 'out' });
  });
  return next;
}

/** `items` has to stay the same array until something changes. */
export function useLeaving<T>(items: T[], keyOf: (item: T) => string): Shown<T>[] {
  const [last, setLast] = useState(() => ({
    items,
    shown: items.map((item): Shown<T> => ({ key: keyOf(item), item, state: 'still' })),
  }));
  let { shown } = last;
  // While drawing, so nothing is missing for a frame.
  if (last.items !== items) {
    shown = withLeaving(last.shown, items, keyOf);
    if (motionLevel() === 'off') shown = shown.filter((s) => s.state !== 'out');
    setLast({ items, shown });
  }
  useEffect(() => {
    if (shown.every((s) => s.state === 'still')) return;
    const timer = window.setTimeout(() => {
      setLast((now) => ({
        ...now,
        shown: now.shown.filter((s) => s.state !== 'out').map((s) => ({ ...s, state: 'still' })),
      }));
    }, OVER);
    return () => window.clearTimeout(timer);
  }, [shown]);
  return shown;
}
