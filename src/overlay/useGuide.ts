// A pack's study guide and what it covers, for the overlay.

import { useEffect, useMemo, useState } from 'react';

import { readGuide, type PackGuide } from '@/lib/app/native';
import { pagesOf } from '@/lib/pack/guidePages';
import { detectLanguage } from '@/lib/pack/language';
import { renderGuide, type GuideSection } from '@/lib/pack/markdown';
import { coverageSchema, type CoverageFile } from '@/lib/pack/schema';
import { readOutput } from '@/lib/pack/validate';
import { asApiError } from '@/lib/store/errors';
import type { PackRow } from '@/lib/store/packs';

export type Guide = {
  packId: string;
  /** Empty when the pack has none. */
  pages: GuideSection[];
  coverage: CoverageFile | null;
  language: string;
};

/** null while it is read. `version` goes up when packs change. */
export function useGuide(pack: PackRow | null, version: number): { guide: Guide | null; error: string | null } {
  const [read, setRead] = useState<{ id: string; found: PackGuide } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const id = pack?.id;

  useEffect(() => {
    if (!id) return;
    let current = true;
    readGuide(id)
      .then((found) => {
        if (!current) return;
        setError(null);
        // The same text again draws nothing again.
        setRead((old) =>
          old?.id === id && old.found.guide === found.guide && old.found.coverage === found.coverage ? old : { id, found },
        );
      })
      .catch((err) => current && setError(asApiError(err, 'The study guide can’t be read.').message));
    return () => {
      current = false;
    };
  }, [id, version]);

  const wanted = pack?.language ?? 'auto';
  const guide = useMemo<Guide | null>(() => {
    // Not the pack's before.
    if (!read || read.id !== id) return null;
    const text = read.found.guide ?? '';
    const language = wanted === 'auto' ? (detectLanguage(text).base ?? 'auto') : wanted;
    return {
      packId: read.id,
      pages: text.trim() ? pagesOf(renderGuide(text, language)) : [],
      coverage: readOutput(read.found.coverage, coverageSchema),
      language,
    };
  }, [read, id, wanted]);

  return { guide, error };
}
