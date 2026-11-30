// Guesses about course materials from their names and the start of their
// text: what each file is, what the pack could be called, and which language
// they are in. All of them only fill in or hint; the user decides.

import { detectLanguage, langByCode, type Base } from './language';
import type { SOURCE_ROLES } from './schema';

export type SourceRole = (typeof SOURCE_ROLES)[number];

/** A name without accents, in lower case: "Lösungen", also as macOS writes it ("Lo¨sungen"), is "losungen". */
const plain = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/g, 'ss')
    .toLowerCase();

/** Whole words only where a short one could be part of another. First match wins. */
const ROLE_WORDS: [SourceRole, RegExp][] = [
  ['objectives', /lernziel|leistungsziel|objecti[fv]|obiettiv|objetivo|learning ?(goal|outcome|target)|\blz\b/],
  ['solutions', /l(o|oe)sung|soluti?on|soluzion|solucion|corrig|\banswers?\b|answer ?key|musterantwort|\bl(o|oe)s\b/],
  ['notes', /notiz|\bnotes?\b|mitschrift|zusammenfassung|summary|resume\b|riassunto|apuntes|appunti|\bnotas\b/],
  ['handout', /handout|skript|script|folien|slides?\b|prasentation|presentation|praesentation|arbeitsblatt|worksheet|theorie|theory|dossier|unterlagen|\bab\b/],
];

/** "Biology_LernzieleXY12b.pdf" → "biology lernziele xy12b" */
const words = (name: string) =>
  plain(
    name
      .replace(/\.[^.]+$/, '')
      .normalize('NFC')
      .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
      .replace(/[_\-.,;:()[\]+]+/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();

/** What a file is, from its name; a presentation without a better hint is a handout. */
export function guessRole(name: string): SourceRole {
  const w = words(name);
  const hit = ROLE_WORDS.find(([, pattern]) => pattern.test(w));
  return hit ? hit[0] : /\.pptx$/i.test(name) ? 'handout' : 'other';
}

/** Words in file names that say nothing about the subject. */
const NOISE =
  /^(\d+|v\d+|final|neu|new|copy|kopie|kap|kapitel|chapter|teil|part|thema|prufung|exam|test|der|die|das|the|and|und|of|zu|for|fur|fuer|scan|pasted|dokument|document)$/;
/** Class codes like "XY12b" or "AB23b", and dates like "2026" or "HS26". */
const CODE = /^([a-z]{1,4}\d{2}[a-z]?|\d{4})$/;

/**
 * A title from the files' names: what is left of the objectives' name (else
 * of the first one that has something left) without role words, class codes
 * and numbers. Empty when nothing is.
 */
export function guessTitle(files: { name: string; role: SourceRole }[]): string {
  const ordered = [...files.filter((f) => f.role === 'objectives'), ...files.filter((f) => f.role !== 'objectives')];
  for (const file of ordered) {
    const kept = file.name
      .normalize('NFC')
      .replace(/\.[^.]+$/, '')
      .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
      .split(/[\s_\-.,;:()[\]+]+/)
      .filter((word) => {
        const w = plain(word);
        return w && !NOISE.test(w) && !CODE.test(w) && !ROLE_WORDS.some(([, pattern]) => pattern.test(w)) && !/^(learning|answer|key)$/.test(w);
      })
      .join(' ');
    if (/\p{L}{2}/u.test(kept)) return (kept[0].toUpperCase() + kept.slice(1)).slice(0, 200);
  }
  return '';
}

const LANGUAGE_NAMES: Record<Base, string> = {
  de: 'German',
  en: 'English',
  fr: 'French',
  it: 'Italian',
  es: 'Spanish',
};

/**
 * Shown under the language when the materials look like another one than the
 * pack will be in. Null when they match, can't be told, or the pack follows
 * them anyway.
 */
export function languageHint(samples: string[], code: string): string | null {
  const lang = code === 'auto' ? undefined : langByCode(code);
  if (!lang) return null;
  const found = detectLanguage(samples.join('\n'));
  if (!found.base || found.base === lang.base || found.share <= 0.45) return null;
  return `Your materials look ${LANGUAGE_NAMES[found.base]}. The pack will be in ${lang.name}.`;
}
