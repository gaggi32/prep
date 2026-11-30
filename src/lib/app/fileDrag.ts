// Dragging one of a pack's files out of the window, onto the desktop or into
// another app. The system drags it (drag_file_out in lib.rs): HTML's own drag
// can't give another app a file.

import type { PointerEvent as ReactPointerEvent } from 'react';

import { dragFileOut } from './native';

/** How far the pointer moves before a click becomes a drag, in px. */
export const DRAG_START = 6;

/** Whether pressing here can become a drag. A finger scrolls, and keys mean something else. */
export const canDrag = (e: ReactPointerEvent) =>
  e.button === 0 && e.pointerType !== 'touch' && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;

/** For a file's pointerdown. `path` is its place in the pack. */
export function pressFile(e: ReactPointerEvent, packId: string, path: string, onError: (err: unknown) => void) {
  if (!canDrag(e)) return;
  const { pointerId, clientX, clientY } = e;
  const listening = new AbortController();
  const on = { signal: listening.signal };
  const stop = (other: PointerEvent) => other.pointerId === pointerId && listening.abort();
  window.addEventListener(
    'pointermove',
    (move) => {
      if (move.pointerId !== pointerId) return;
      // Let go where nothing could tell.
      if (!(move.buttons & 1)) return listening.abort();
      if (Math.hypot(move.clientX - clientX, move.clientY - clientY) < DRAG_START) return;
      listening.abort();
      dragFileOut(packId, path).catch(onError);
    },
    on,
  );
  window.addEventListener('pointerup', stop, on);
  window.addEventListener('pointercancel', stop, on);
}
