// Exercises in single items, for the overlay: one question, statement, table
// row, field or sentence at a time, or an open question. Each item is a small
// exercise of its own, so the fields and the grading are the same as for the
// whole one. Pure.

import { clozeGaps, slots } from '@/lib/pack/grade';
import type { SavedExercise } from '@/lib/pack/results';
import type { Exercise } from '@/lib/pack/schema';

import { shuffled } from './dom';

export type Item = {
  /** The exercise it is from. */
  ex: Exercise;
  /** Only this item. A table row is a form here: its cells are too wide side by side. */
  part: Exercise;
  /** The slots of `part`, in their order, as `ex` calls them. */
  keys: string[];
  /** A table row's label. */
  prompt?: string;
};

// ------------------------------------------------------------------- sentences

/** Where a sentence can end: a line break, or . ! ? … before a capital letter or a gap. */
const END = /\n+|[.!?…][»”")*]*[^\S\n]+(?=[«„“"(*]*(?:\p{Lu}|\[\[))/gu;

/** Before a full stop that ends no sentence: "z. B.", "1. Januar", "Art. 5". */
const SHORT =
  /(?:^|[\s(.])(?:\p{L}|\d{1,2}|Art|Abs|Nr|Ziff|Kap|S|bzw|ca|evtl|ggf|inkl|exkl|max|min|usw|vgl|Dr|Prof|Mr|Mrs|Ms|No|vs|approx|e\.g|i\.e|art|al|cf|env|ecc|es|Sr|Sra|pág)$/u;

const count = (s: string, what: string) => s.split(what).length - 1;

/** Nothing open at its end: no gap, no bold, no italics. */
const closed = (s: string) =>
  count(s, '[[') === count(s, ']]') && count(s, '*') % 2 === 0 && count(s, '**') % 2 === 0 && count(s, '_') % 2 === 0;

/**
 * A gap text's sentences, each with a gap. One without a gap stays with the
 * next one, whose meaning may depend on it. Together they are the text.
 */
export function sentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (const m of text.matchAll(END)) {
    const end = m.index + m[0].length;
    const part = text.slice(start, end);
    if (m[0][0] === '.' && SHORT.test(text.slice(start, m.index))) continue;
    if (!closed(part) || clozeGaps(part).length === 0) continue;
    out.push(part);
    start = end;
  }
  const rest = text.slice(start);
  if (clozeGaps(rest).length > 0 || out.length === 0) out.push(rest);
  else out[out.length - 1] += rest;
  return out;
}

// ----------------------------------------------------------------------- items

export function itemsOf(ex: Exercise): Item[] {
  switch (ex.kind) {
    case 'mc':
      return ex.questions.map((q, i) => ({ ex, part: { ...ex, questions: [q] }, keys: [`q${i}`] }));
    case 'tf':
      return ex.items.map((item, i) => ({ ex, part: { ...ex, items: [item] }, keys: [`t${i}`] }));
    case 'table': {
      const { columns, rows, rowHead: _, ...common } = ex;
      return rows.map((row, r) => ({
        ex,
        part: {
          ...common,
          kind: 'form',
          fields: columns.map(({ head, options }, c) => ({
            type: 'choice',
            label: head,
            options,
            answer: row.answers[c] ?? '',
          })),
        },
        keys: columns.map((_, c) => `r${r}c${c}`),
        prompt: row.label,
      }));
    }
    case 'form':
      return ex.fields.map((field, i) => ({ ex, part: { ...ex, fields: [field] }, keys: [`f${i}`] }));
    case 'cloze': {
      let gap = 0;
      return sentences(ex.text).map((text) => ({
        ex,
        part: { ...ex, text: text.trim() },
        keys: clozeGaps(text).map(() => `g${gap++}`),
      }));
    }
    case 'open':
      return [{ ex, part: ex, keys: ['self'] }];
  }
}

// ---------------------------------------------------------------------- rounds

/** 0 for a mistake, 1 for something not checked yet, 2 when all of it is right. */
function rank(item: Item, saved: ReadonlyMap<string, SavedExercise>): number {
  const checked = saved.get(item.ex.id)?.checked ?? {};
  const each = slots(item.part).map(({ points }, i) => {
    const was = checked[item.keys[i]];
    return !was ? 1 : was.got < points ? 0 : 2;
  });
  return Math.min(...each);
}

/**
 * The share of a round that is kept for what was not checked yet. Without it,
 * as many mistakes as a round is long would keep everything new out of it. (A
 * round of one has no room to share.)
 */
const NEW_SHARE = 0.4;

/**
 * Up to `size` items: mistakes, but not in the places kept for what was not
 * checked yet; then that; then the rest. Places one kind can't fill go to the
 * next. Mixed by `seed`, but items of one exercise keep their order: they can
 * build on each other.
 */
export function drawRound(
  exercises: Exercise[],
  saved: ReadonlyMap<string, SavedExercise>,
  size: number,
  seed: string,
): Item[] {
  // An id that is there twice (the pack check says so) has one result.
  const unique = exercises.filter((ex, i) => exercises.findIndex((e) => e.id === ex.id) === i);
  const all = unique.flatMap(itemsOf).filter((item) => item.keys.length > 0);
  const place = new Map(all.map((item, i) => [item, i]));
  const mixed = shuffled(all, seed).map((item) => ({ item, rank: rank(item, saved) }));
  const [mistakes, unchecked, right] = [0, 1, 2].map((r) => mixed.filter((m) => m.rank === r).map((m) => m.item));
  const kept = Math.min(unchecked.length, Math.round(size * NEW_SHARE));
  const again = mistakes.slice(0, size - kept);
  const picked = [...again, ...unchecked, ...right].slice(0, size);

  const inOrder = new Map<string, Item[]>();
  for (const item of [...picked].sort((a, b) => place.get(a)! - place.get(b)!)) {
    inOrder.set(item.ex.id, [...(inOrder.get(item.ex.id) ?? []), item]);
  }
  return picked.map((item) => inOrder.get(item.ex.id)!.shift()!);
}

/** Whether the round has another item of the exercise after the one at `at`. */
export const moreToCome = (round: Item[], at: number) =>
  round.slice(at + 1).some((item) => item.ex.id === round[at].ex.id);
