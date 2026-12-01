// What the user describes, compared with what a scan finds. Only words are
// compared, on this device and without AI. It decides what is opened first
// and shown first, never what may be opened.

/** Words that say nothing about what is meant: English, German, French, Italian. */
const FILLER = new Set(
  (
    'a an and any all are as at by find for from i in into is it me my of on or please search show some that the to with want need everything about ' +
    'alle alles als am an auf aus bei bitte das dem den der des die ein eine einen einer es finde finden für im in ist ich mir mit nach oder such suche suchen und vom von was wo zu zum zur über brauche ' +
    'les des une un le la de du et en pour sur dans avec cherche je il lo gli i e di da per con su cerca'
  ).split(' '),
);

/** Words for a kind of file, and what such an item has. */
const KINDS: Record<string, string> = {
  pdf: 'pdf', pdfs: 'pdf',
  word: 'docx', docx: 'docx',
  folien: 'pptx', folie: 'pptx', slides: 'pptx', slide: 'pptx', powerpoint: 'pptx', prasentation: 'pptx', prasentationen: 'pptx', pptx: 'pptx', diapositives: 'pptx',
  bild: 'image', bilder: 'image', picture: 'image', pictures: 'image', image: 'image', images: 'image', foto: 'image', fotos: 'image', photo: 'image', photos: 'image', immagini: 'image',
  video: 'video', videos: 'video', film: 'video', filme: 'video',
  audio: 'audio', podcast: 'audio', podcasts: 'audio',
};
const KIND_OF: Record<string, string> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
  mp4: 'video', m4v: 'video', mov: 'video', webm: 'video', avi: 'video',
  mp3: 'audio', m4a: 'audio', wav: 'audio',
};

export function words(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/ß/g, 'ss')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

const filler = new Set([...FILLER].flatMap(words));

/** The words that count, each once. */
export function wanted(description: string): string[] {
  return [...new Set(words(description))].filter((w) => !filler.has(w) && (w.length > 1 || /\d/.test(w))).slice(0, 30);
}

/** Whether a word means another: "gear" and "gears", "lernziele" in "velolernziele". */
function fits(want: string, word: string): boolean {
  if (want === word) return true;
  // A number is only itself: week 1 isn't week 10.
  if (/^\d+$/.test(want) || /^\d+$/.test(word)) return false;
  const [short, long] = want.length < word.length ? [want, word] : [word, want];
  if (short.length >= 4 && long.startsWith(short) && long.length - short.length <= 4) return true;
  return want.length >= 5 && word.includes(want);
}

/**
 * How much of what is wanted is in these texts, from 0 to 1. `type` is the
 * item's kind or ending. Without anything wanted, it is 0.
 */
export function score(want: string[], texts: string[], type = ''): number {
  if (want.length === 0) return 0;
  const found = new Set(texts.flatMap(words));
  const kind = KIND_OF[type] ?? type;
  let hits = 0;
  for (const word of want) {
    if (KINDS[word] !== undefined && KINDS[word] === kind) hits++;
    else if (found.has(word)) hits++;
    else for (const other of found) {
      if (!fits(word, other)) continue;
      hits += 0.8;
      break;
    }
  }
  return hits / want.length;
}
