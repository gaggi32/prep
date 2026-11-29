// Smaller, larger, and the whole width of the window, for a pack's documents.

import { ZOOMS, type DocView } from '@/lib/app/zoom';

export function DocTools({ zoom, wide, move, setWide }: DocView) {
  return (
    <div className="dv-tools" role="group" aria-label="Size">
      <button
        type="button"
        className="dv-btn"
        title="Smaller (Ctrl and −)"
        aria-label="Smaller"
        disabled={zoom <= ZOOMS[0]}
        onClick={() => move('out')}
      >
        −
      </button>
      <button
        type="button"
        className="dv-btn dv-btn--now"
        title="Back to 100% (Ctrl and 0)"
        aria-label={`${zoom}%, back to 100%`}
        onClick={() => move('reset')}
      >
        {zoom}%
      </button>
      <button
        type="button"
        className="dv-btn"
        title="Larger (Ctrl and +)"
        aria-label="Larger"
        disabled={zoom >= ZOOMS[ZOOMS.length - 1]}
        onClick={() => move('in')}
      >
        +
      </button>
      <button
        type="button"
        className="dv-btn dv-btn--wide"
        title="Use the whole width of the window"
        aria-pressed={wide}
        onClick={() => setWide(!wide)}
      >
        full width
      </button>
    </div>
  );
}
