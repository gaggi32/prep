// Dragging a pack in the library. HTML's own drag and drop does nothing here:
// Tauri handles the files dropped on the window, and that takes its place. So
// this follows the pointer itself. What takes a pack has `data-drop`, and what
// that says is where the pack was dropped.
//
// Outside the window, the system goes on dragging the pack's files, onto the
// desktop or into another app. They are made as soon as the pointer rests on a
// pack, or at least when the drag starts (lib/export/drag.ts). Only the system
// knows about the pointer then, so a pack brought back into the window lights
// nothing up, but what it is dropped on still takes it.

import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';

import { prepareDrag } from '@/lib/export/drag';

import { canDrag, DRAG_START } from './fileDrag';
import { dragPackOut } from './native';
import { motionLevel } from './theme';

/** So far over the window's edge is outside, in px: not yet when just missing
    a folder at the edge, or on the title bar. */
const OVER = 8;
const OVER_TOP = 40;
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

/** Whether the pointer at `x`, `y` has left a page this large. */
export function isOutside(x: number, y: number, width: number, height: number): boolean {
  return x < -OVER || x >= width + OVER || y < -OVER_TOP || y >= height + OVER;
}

const dropAt = (x: number, y: number) =>
  document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-drop]') ?? null;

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
 * `onDrop` runs when one was dropped on something that takes it, `onProblem`
 * when one could not be dragged out of the window.
 */
export function usePackDrag(
  onDrop: (packId: string, target: string) => void,
  onProblem: (err: unknown) => void,
): {
  drag: PackDrag | null;
  press: (e: ReactPointerEvent<HTMLElement>, packId: string) => void;
} {
  const [drag, setDrag] = useState<PackDrag | null>(null);
  const latest = useRef({ onDrop, onProblem });
  useEffect(() => {
    latest.current = { onDrop, onProblem };
  });
  /** The pack last dragged out: its file can be dropped back on the window. */
  const out = useRef<string | null>(null);
  useEffect(() => {
    const back = getCurrentWebviewWindow().listen<[number, number]>('pack-back', ({ payload: [x, y] }) => {
      const where = dropAt(x, y)?.dataset.drop;
      if (out.current !== null && where !== undefined) latest.current.onDrop(out.current, where);
      out.current = null;
    });
    return () => void back.then((off) => off());
  }, []);
  /** Ends the one going on. */
  const stop = useRef<(() => void) | null>(null);
  // The library can go away meanwhile: the tray can open another screen.
  useEffect(() => () => stop.current?.(), []);

  function press(e: ReactPointerEvent<HTMLElement>, packId: string) {
    // For a finger, there is the pack's ⋯ menu.
    if (stop.current || !canDrag(e)) return;
    const tile = e.currentTarget;
    const id = e.pointerId;
    const from = { x: e.clientX, y: e.clientY };
    let at = from;
    let ghost: HTMLElement | null = null;
    let started = false;
    let target: HTMLElement | null = null;
    let frame = 0;
    /** The pack's files for outside the window: null while they are made. */
    let files: { key: string } | { problem: unknown } | null = null;
    const listening = new AbortController();

    const outside = () => isOutside(at.x, at.y, window.innerWidth, window.innerHeight);

    /** Outside the window, the system drags the files once they are made. */
    function leaveWindow() {
      // It can be back inside, or dropped, when they are.
      if (!files || !outside() || listening.signal.aborted) return;
      end(false);
      if ('problem' in files) return latest.current.onProblem(files.problem);
      out.current = packId;
      dragPackOut(files.key).catch((err) => latest.current.onProblem(err));
    }

    function makeFiles() {
      prepareDrag(packId)
        .then(
          (key) => (files = { key }),
          // It may only be on its way to a folder: that needs no files.
          (problem: unknown) => (files = { problem }),
        )
        .then(leaveWindow);
    }

    function look() {
      const found = dropAt(at.x, at.y);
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
      makeFiles();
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
        if (!started && Math.hypot(at.x - from.x, at.y - from.y) < DRAG_START) return;
        if (!started) start();
        if (ghost) ghost.style.translate = `${at.x}px ${at.y}px`;
        look();
        leaveWindow();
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
        if (where !== undefined) latest.current.onDrop(packId, where);
        else if (started && !files && outside()) {
          latest.current.onProblem('The files were still being made. Hold the pack outside the window a little longer.');
        }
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
