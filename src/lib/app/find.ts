// Finding packs and settings by what is typed: every word has to be in there
// somewhere, whatever its case and accents.

const plain = (text: string) =>
  text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/ß/g, 'ss');

export const wordsOf = (query: string): string[] => plain(query).split(/\s+/).filter(Boolean);

/** Without words, everything fits. */
export function fits(words: string[], ...texts: string[]): boolean {
  const all = plain(texts.join('\n'));
  return words.every((word) => all.includes(word));
}
