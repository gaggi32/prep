// How large documents are shown: the steps, and the keys and the wheel that
// change them. Kept in settings.json (docZoom, docWide).

import { useCallback, useEffect, useRef, useState } from 'react';

import { useSettings } from './settings';

/** Percent. The ends are also the limits in settings.rs. */
export const ZOOMS = [50, 75, 90, 100, 110, 125, 150, 175, 200, 250, 300];

export type ZoomMove = 'in' | 'out' | 'reset';

/** The next step from `zoom`, which need not be one itself. */
export function zoomTo(zoom: number, move: ZoomMove): number {
  if (move === 'reset') return 100;
  if (move === 'in') return ZOOMS.find((z) => z > zoom) ?? ZOOMS[ZOOMS.length - 1];
  return ZOOMS.findLast((z) => z < zoom) ?? ZOOMS[0];
}

type Keys = Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>;

/** Ctrl (⌘ on a Mac) with +, − or 0. Not with Alt: AltGr is Ctrl+Alt. */
export function zoomKey({ key, ctrlKey, metaKey, altKey }: Keys): ZoomMove | null {
  if (!(ctrlKey || metaKey) || altKey) return null;
  // "=" is the + key without Shift on US keyboards.
  if (key === '+' || key === '=') return 'in';
  if (key === '-' || key === '_') return 'out';
  return key === '0' ? 'reset' : null;
}

/** A wheel notch is about 100; a touchpad's pinch sends many small steps. */
const WHEEL_STEP = 60;
/** Every notch would write the file otherwise. */
const SAVE_AFTER = 400;

export type DocView = {
  zoom: number;
  wide: boolean;
  move: (move: ZoomMove) => void;
  setWide: (wide: boolean) => void;
};

/** The zoom and width of documents, with their keys and the wheel, while a pack is open. */
export function useDocView(): DocView {
  const { settings, save } = useSettings();
  /** Chosen here and not saved yet: shown at once. */
  const [chosen, setChosen] = useState<{ docZoom?: number; docWide?: boolean }>({});
  const zoom = chosen.docZoom ?? settings?.docZoom ?? 100;
  const wide = chosen.docWide ?? settings?.docWide ?? false;

  // The newest of each, for what runs later.
  const now = useRef({ settings, save, chosen });
  now.current = { settings, save, chosen };

  const flush = useCallback(() => {
    const { settings: current, save: store, chosen: picked } = now.current;
    if (!current || Object.keys(picked).length === 0) return;
    store({ ...current, ...picked })
      .catch(() => {
        /* not remembered, still applied */
      })
      // Unless it was changed again meanwhile.
      .then(() => setChosen((c) => (c === picked ? {} : c)));
  }, []);

  useEffect(() => {
    if (Object.keys(chosen).length === 0) return;
    const timer = window.setTimeout(flush, SAVE_AFTER);
    return () => window.clearTimeout(timer);
  }, [chosen, flush]);
  // Leaving the pack right after a change.
  useEffect(() => flush, [flush]);

  const move = useCallback((m: ZoomMove) => {
    setChosen((c) => ({ ...c, docZoom: zoomTo(c.docZoom ?? now.current.settings?.docZoom ?? 100, m) }));
  }, []);
  const setWide = useCallback((docWide: boolean) => setChosen((c) => ({ ...c, docWide })), []);

  // For pack.css. On the page itself: the app's frame grows with it.
  useEffect(() => {
    const root = document.documentElement;
    root.style.setProperty('--doc-zoom', String(zoom / 100));
    root.dataset.doc = wide ? 'wide' : 'normal';
    return () => {
      root.style.removeProperty('--doc-zoom');
      delete root.dataset.doc;
    };
  }, [zoom, wide]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const m = zoomKey(e);
      if (!m) return;
      e.preventDefault();
      move(m);
    };
    let turned = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      // The other way: what was left of this one doesn't count.
      if (Math.sign(e.deltaY) !== Math.sign(turned)) turned = 0;
      turned += e.deltaY;
      if (Math.abs(turned) < WHEEL_STEP) return;
      move(turned < 0 ? 'in' : 'out');
      turned = 0;
    };
    window.addEventListener('keydown', onKey);
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('wheel', onWheel);
    };
  }, [move]);

  return { zoom, wide, move, setWide };
}
