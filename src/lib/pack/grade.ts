// Grading, shared by the in-app exercises, the overlay's practice mode, the
// standalone HTML export and the pack check after a run. Pure functions: an
// exercise plus the student's answers in, points out.
//
// Answers are keyed per gradable item ("slot"): see `slots()` for the keys.

import type { Exercise, Field } from './schema';

// ------------------------------------------------------------------ normalising

/** Case, spaces, punctuation and umlaut spelling do not matter: "Bonus-Malus" = "bonusmalus". */
export const norm = (s: string): string =>
  (s ?? '')
    .toLowerCase()
    .normalize('NFC') // a decomposed "ü" (u + ¨) becomes one letter first
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // then é → e
    .replace(/[^a-z0-9]/g, '');

/**
 * A typed number: "18'000", "18’000", "18 000", "18000.-", "CHF 18000", "62,5 %",
 * "1.800" (dots as thousands separators), "1,234.5", "1.234,5". A number that
 * starts with 0 has no thousands: "0,125" is an eighth. NaN when it is not a
 * number.
 */
export function parseNumber(input: string): number {
  let s = String(input ?? '').trim();
  s = s.replace(/chf|fr\.|sfr\.?|eur|€|\$|%/gi, '').replace(/[\s'’`´  ]/g, '');
  s = s.replace(/\.[-–]+$/, '').replace(/[-–]+$/, '');
  if (/^-?[1-9]\d{0,2}(\.\d{3})+(,\d+)?$/.test(s)) s = s.replace(/\./g, '');
  else if (/^-?[1-9]\d{0,2}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  s = s.replace(',', '.');
  if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(s)) return NaN;
  return Number(s);
}

/** What was typed, without the field's own unit after it: "6 m" is 6, but "6 km" is not a number. */
function withoutUnit(given: string, unit = ''): string {
  const typed = given.trim();
  const at = typed.length - unit.length;
  return unit && typed.slice(at).toLowerCase() === unit.toLowerCase() ? typed.slice(0, at) : typed;
}

const asList = (a: string | string[]) => (Array.isArray(a) ? a : [a]);

// ------------------------------------------------------------------------ slots

/** One gradable thing in an exercise, worth `points`. */
export type Slot = { key: string; points: number };

export function slots(ex: Exercise): Slot[] {
  switch (ex.kind) {
    case 'mc':
      return ex.questions.map((_, i) => ({ key: `q${i}`, points: 1 }));
    case 'tf':
      return ex.items.map((_, i) => ({ key: `t${i}`, points: 1 }));
    case 'table':
      return ex.rows.flatMap((_, r) => ex.columns.map((_, c) => ({ key: `r${r}c${c}`, points: 1 })));
    case 'form':
      return ex.fields.map((_, i) => ({ key: `f${i}`, points: 1 }));
    case 'cloze':
      return clozeGaps(ex.text).map((_, i) => ({ key: `g${i}`, points: 1 }));
    case 'open':
      return [{ key: 'self', points: 2 }];
  }
}

export const maxPoints = (ex: Exercise) => slots(ex).reduce((n, s) => n + s.points, 0);

/** The answers inside `[[…]]`, in order. */
export function clozeGaps(text: string): string[] {
  return [...text.matchAll(/\[\[(.+?)\]\]/g)].map((m) => m[1].trim());
}

// ---------------------------------------------------------------------- grading

/** What the student gave: mc → option index as string, tf → "true"/"false", open → "0"|"1"|"2". */
export type Answers = Record<string, string>;

export type SlotResult = { key: string; got: number; max: number; answered: boolean };

export function fieldCorrect(f: Field, given: string): boolean {
  // What is shown as the solution is right, also "Regress (Rückgriff)".
  if ('show' in f && norm(given) !== '' && norm(given) === norm(f.show)) return true;
  switch (f.type) {
    case 'number': {
      const v = parseNumber(withoutUnit(given, f.unit));
      return Number.isFinite(v) && Math.abs(v - f.answer) <= (f.tolerance ?? 0.5) + 1e-9;
    }
    case 'choice':
      return asList(f.answer).includes(given);
    case 'text':
      return given.trim() !== '' && f.accept.map(norm).includes(norm(given));
    case 'keywords': {
      const n = norm(given);
      const hits = new Set(f.keywords.map(norm).filter((k) => k && n.includes(k)));
      return hits.size >= f.min;
    }
  }
}

export function grade(ex: Exercise, answers: Answers): SlotResult[] {
  const out: SlotResult[] = [];
  const push = (key: string, max: number, answered: boolean, got: number) => out.push({ key, max, answered, got });
  const has = (k: string) => (answers[k] ?? '').trim() !== '';

  switch (ex.kind) {
    case 'mc':
      ex.questions.forEach((q, i) => push(`q${i}`, 1, has(`q${i}`), answers[`q${i}`] === String(q.answer) ? 1 : 0));
      break;
    case 'tf':
      ex.items.forEach((t, i) => push(`t${i}`, 1, has(`t${i}`), answers[`t${i}`] === String(t.answer) ? 1 : 0));
      break;
    case 'table':
      ex.rows.forEach((row, r) =>
        ex.columns.forEach((_, c) => {
          const k = `r${r}c${c}`;
          push(k, 1, has(k), has(k) && asList(row.answers[c]).includes(answers[k]) ? 1 : 0);
        }),
      );
      break;
    case 'form':
      ex.fields.forEach((f, i) => push(`f${i}`, 1, has(`f${i}`), has(`f${i}`) && fieldCorrect(f, answers[`f${i}`]) ? 1 : 0));
      break;
    case 'cloze':
      clozeGaps(ex.text).forEach((a, i) => push(`g${i}`, 1, has(`g${i}`), answers[`g${i}`] === a ? 1 : 0));
      break;
    case 'open': {
      const v = Number(answers.self);
      push('self', 2, has('self'), [0, 1, 2].includes(v) ? v : 0);
      break;
    }
  }
  return out;
}

export const total = (r: SlotResult[]) => ({
  got: r.reduce((n, s) => n + s.got, 0),
  max: r.reduce((n, s) => n + s.max, 0),
});

// --------------------------------------------------------------------- solution

/** The answers that score full points: what "Show solution" displays and what the pack check feeds back in. */
export function solution(ex: Exercise): Answers {
  const a: Answers = {};
  switch (ex.kind) {
    case 'mc':
      ex.questions.forEach((q, i) => (a[`q${i}`] = String(q.answer)));
      break;
    case 'tf':
      ex.items.forEach((t, i) => (a[`t${i}`] = String(t.answer)));
      break;
    case 'table':
      ex.rows.forEach((row, r) => ex.columns.forEach((_, c) => (a[`r${r}c${c}`] = asList(row.answers[c])[0])));
      break;
    case 'form':
      ex.fields.forEach((f, i) => {
        a[`f${i}`] =
          f.type === 'number' ? String(f.answer)
          : f.type === 'choice' ? asList(f.answer)[0]
          : f.type === 'text' ? f.accept[0]
          : f.keywords.slice(0, f.min).join(' ');
      });
      break;
    case 'cloze':
      clozeGaps(ex.text).forEach((g, i) => (a[`g${i}`] = g));
      break;
    case 'open':
      a.self = '2';
      break;
  }
  return a;
}

/** The solution as display text per slot (for the "✓ …" labels), its numbers as `lang` writes them. */
export function solutionText(ex: Exercise, key: string, lang: string): string {
  if (ex.kind === 'mc') return ex.questions[Number(key.slice(1))]?.options[ex.questions[Number(key.slice(1))].answer] ?? '';
  if (ex.kind === 'tf') return String(ex.items[Number(key.slice(1))]?.answer);
  if (ex.kind === 'table') {
    const [, r, c] = /^r(\d+)c(\d+)$/.exec(key) ?? [];
    return asList(ex.rows[Number(r)]?.answers[Number(c)] ?? '').join(' / ');
  }
  if (ex.kind === 'form') {
    const f = ex.fields[Number(key.slice(1))];
    if (!f) return '';
    if (f.type === 'number') return `${formatNumber(f.answer, lang)}${f.unit ? ` ${f.unit}` : ''}`;
    if (f.type === 'choice') return asList(f.answer).join(' / ');
    return f.show;
  }
  if (ex.kind === 'cloze') return clozeGaps(ex.text)[Number(key.slice(1))] ?? '';
  return '';
}

/** How a language separates thousands and decimals. */
function numberMarks(lang: string): [thousands: string, decimal: string] {
  if (lang.endsWith('-CH')) return ["'", ','];
  if (lang.startsWith('en')) return [',', '.'];
  if (lang.startsWith('fr')) return ['\u202f', ','];
  return ['.', ','];
}

/** 18000 → "18'000" and 62.5 → "62,5" in de-CH, "18,000" and "62.5" in English. */
export function formatNumber(n: number, lang: string): string {
  const [thousands, decimal] = numberMarks(lang);
  const [int, dec] = String(n).split('.');
  const withSep = int.replace(/\B(?=(\d{3})+(?!\d))/g, thousands);
  return dec ? `${withSep}${decimal}${dec}` : withSep;
}
