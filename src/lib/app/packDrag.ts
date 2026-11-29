// Dragging a pack in the library. HTML's own drag and drop does nothing here:
// Tauri handles the files dropped on the window, and that takes its place. So
// this follows the pointer itself. What takes a pack has `data-drop`, and what
// that says is where the pack was dropped.

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

import { motionLevel } from './theme';

/** How far the pointer moves before a click becomes a drag, in px. */
const START = 6;
/** So near the top or bottom edge, the page scrolls; and how far in a frame at most. */
const EDGE = 70;
const MAX_SCROLL = 16;
/** How far the picture hangs below the pointer, before it is made smaller: app.css. */
const HANG = 48;
/** Longer than how it goes: a window that isn't drawn plays nothing. */
const AT_MOST = 600;

/** How far to scroll in a frame with the pointer at `y`. */
export function edgeScroll(y: number, height: number): number {
  const into = y < EDGE ? y - EDGE : y > height - EDGE ? y - (height - EDGE) : 0;
  return Math.round(Math.max(-1, Math.min(1, into / EDGE)) * MAX_SCROLL);
}

/** The tile's stack, for under the pointer. The page has its styles. */
function picture(tile: HTMLElement): HTMLElement | null {
  const stack = tile.querySelector<HTMLElement>('.pk-stack');
  const page = tile.closest('.rt-page');
  if (!stack || !page) return null;
  const ghost = document.createElement('div');
  ghost.className = `${tile.className} pk-ghost`;
  ghost.classList.remove('is-new');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.style.width = `${stack.offsetWidth}px`;
  ghost.append(stack.cloneNode(true));
  page.append(ghost);
  return ghost;
}

/** The picture goes: into what took the pack, or back to its tile. */
function leave(ghost: HTMLElement, to: Element | null, taken: boolean) {
  const gone = () => ghost.remove();
  const level = motionLevel();
  const box = to?.getBoundingClientRect();
  if (level === 'off' || !box) return gone();
  const end =
    level === 'calm'
      ? { opacity: 0 }
      : {
          translate: `${box.left + box.width / 2}px ${taken ? box.top + box.height / 2 : box.top - HANG}px`,
          scale: taken ? 0.15 : 1,
          opacity: taken ? 0.2 : 0,
        };
  ghost.animate([end], { duration: 240, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'forwards' }).onfinish = gone;
  window.setTimeout(gone, AT_MOST);
}

export type PackDrag = {
  packId: string;
  /** The `data-drop` it is over. */
  over: string | null;
};

/**
 * `drag` is the pack being dragged; `press` goes on a tile's pointerdown.
 * `onDrop` runs when one was dropped on something that takes it.
 */
export function usePackDrag(onDrop: (packId: string, target: string) => void): {
  drag: PackDrag | null;
  press: (e: ReactPointerEvent<HTMLElement>, packId: string) => void;
} {
  const [drag, setDrag] = useState<PackDrag | null>(null);
  const latest = useRef(onDrop);
  useEffect(() => {
    latest.current = onDrop;
  });
  /** Ends the one going on. */
  const stop = useRef<(() => void) | null>(null);
  // The library can go away meanwhile: the tray can open another screen.
  useEffect(() => () => stop.current?.(), []);

  function press(e: ReactPointerEvent<HTMLElement>, packId: string) {
    // A finger scrolls; the pack's ⋯ menu is there for it.
    if (stop.current || e.button !== 0 || e.pointerType === 'touch') return;
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const tile = e.currentTarget;
    const id = e.pointerId;
    const from = { x: e.clientX, y: e.clientY };
    let at = from;
    let ghost: HTMLElement | null = null;
    let started = false;
    let target: HTMLElement | null = null;
    let frame = 0;
    const listening = new AbortController();

    function look() {
      const found = document.elementFromPoint(at.x, at.y)?.closest<HTMLElement>('[data-drop]') ?? null;
      if (found === target) return;
      target = found;
      setDrag({ packId, over: found?.dataset.drop ?? null });
    }

    function scroll() {
      const by = edgeScroll(at.y, window.innerHeight);
      if (by) {
        window.scrollBy(0, by);
        look();
      }
      frame = requestAnimationFrame(scroll);
    }

    function start() {
      started = true;
      // The other tiles don't react to it, and it is still followed outside
      // the window.
      tile.setPointerCapture(id);
      window.getSelection()?.removeAllRanges();
      document.documentElement.dataset.dragging = '';
      ghost = picture(tile);
      setDrag({ packId, over: null });
      frame = requestAnimationFrame(scroll);
    }

    function end(taken: boolean) {
      listening.abort();
      stop.current = null;
      if (!started) return;
      cancelAnimationFrame(frame);
      delete document.documentElement.dataset.dragging;
      if (tile.hasPointerCapture(id)) tile.releasePointerCapture(id);
      if (ghost) leave(ghost, taken ? target : tile.querySelector('.pk-stack'), taken);
      setDrag(null);
    }

    const on = { signal: listening.signal };
    window.addEventListener(
      'pointermove',
      (move) => {
        if (move.pointerId !== id) return;
        // Let go where nothing could tell.
        if (!(move.buttons & 1)) return end(false);
        at = { x: move.clientX, y: move.clientY };
        if (!started && Math.hypot(at.x - from.x, at.y - from.y) < START) return;
        if (!started) start();
        if (ghost) ghost.style.translate = `${at.x}px ${at.y}px`;
        look();
      },
      on,
    );
    window.addEventListener(
      'pointerup',
      (up) => {
        if (up.pointerId !== id) return;
        if (started) {
          at = { x: up.clientX, y: up.clientY };
          look();
          ignoreClick();
        }
        const where = started ? target?.dataset.drop : undefined;
        end(where !== undefined);
        if (where !== undefined) latest.current(packId, where);
      },
      on,
    );
    window.addEventListener('pointercancel', (c) => c.pointerId === id && end(false), on);
    window.addEventListener('blur', () => end(false), on);
    window.addEventListener(
      'keydown',
      (key) => {
        if (key.key !== 'Escape' || !started) return;
        key.preventDefault();
        key.stopPropagation();
        // The button is still held: letting go of it is no click either.
        window.addEventListener('pointerup', ignoreClick, { once: true });
        end(false);
      },
      { ...on, capture: true },
    );
    stop.current = () => end(false);
  }

  return { drag, press };
}

/** The click that comes with letting go would open the pack. */
function ignoreClick() {
  const ignore = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener('click', ignore, { capture: true, once: true });
  // There may be none.
  window.setTimeout(() => window.removeEventListener('click', ignore, { capture: true }), 0);
}
