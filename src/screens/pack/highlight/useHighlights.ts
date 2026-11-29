// A pack's highlights, and changing them. They change on the screen at once
// and are read again when that can't be saved.

import { useCallback, useEffect, useState } from 'react';

import type { Anchor } from '@/lib/highlight/anchor';
import { asApiError } from '@/lib/store/errors';
import {
  addHighlight,
  colorHighlight,
  listHighlights,
  removeHighlight,
  type Color,
  type Highlight,
} from '@/lib/store/highlights';

import { coveredBy } from './paint';

export type Highlights = {
  /** null while they are read. */
  list: Highlight[] | null;
  /** Resolves to its id; null when it could not be saved. */
  add: (anchor: Anchor, color: Color) => Promise<number | null>;
  recolor: (id: number, color: Color) => void;
  remove: (id: number) => void;
};

export function useHighlights(packId: string, onError: (message: string) => void): Highlights {
  const [list, setList] = useState<Highlight[] | null>(null);

  const read = useCallback(async () => setList(await listHighlights(packId)), [packId]);

  useEffect(() => {
    let current = true;
    setList(null);
    listHighlights(packId)
      .then((found) => current && setList(found))
      .catch((err) => current && onError(asApiError(err, 'Your highlights could not be read.').message));
    return () => {
      current = false;
    };
  }, [packId, onError]);

  const failed = useCallback(
    (err: unknown) => {
      onError(asApiError(err, 'Your highlight could not be saved.').message);
      void read().catch(() => {});
    },
    [onError, read],
  );

  return {
    list,
    add: async (anchor, color) => {
      const covered = coveredBy(anchor, list ?? []);
      try {
        const id = await addHighlight(packId, color, anchor, covered);
        setList((all) => [...(all ?? []).filter((h) => !covered.includes(h.id)), { id, color, anchor }]);
        return id;
      } catch (err) {
        failed(err);
        return null;
      }
    },
    recolor: (id, color) => {
      setList((all) => all && all.map((h) => (h.id === id ? { ...h, color } : h)));
      colorHighlight(id, color).catch(failed);
    },
    remove: (id) => {
      setList((all) => all && all.filter((h) => h.id !== id));
      removeHighlight(id).catch(failed);
    },
  };
}
