// The glossary as a file Flashcards opens with "Open shared set". Its format:
// C:\dev\flashcards\src\lib\store\transfer.ts.

import type { GlossaryFile } from '@/lib/pack/schema';

/** Flashcards refuses the whole file for a longer folder name; a subject can be 100 long. */
export const MAX_FOLDER = 60;

export function flashcardsFile(title: string, subject: string, glossary: GlossaryFile): string {
  const cards = glossary.terms.map(({ term, alt, definition }) => ({
    term: alt ? `${term} (${alt})` : term,
    definition,
  }));
  const set = { title, folder: subject.slice(0, MAX_FOLDER).trim() || null, cards };
  return JSON.stringify({ format: 'flashcards', version: 1, sets: [set] }, null, 2);
}
