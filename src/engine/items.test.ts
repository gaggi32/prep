import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import { clozeGaps, grade, maxPoints, slots, solution, solutionText, type Answers } from '@/lib/pack/grade';
import type { SavedExercise } from '@/lib/pack/results';
import { exercisesSchema, type Exercise } from '@/lib/pack/schema';

import { drawRound, itemsOf, moreToCome, sentences, type Item } from './items';

const file = exercisesSchema.parse(JSON.parse(readFileSync('fixtures/bicycles/out/exercises.json', 'utf8')));
const all = file.sections.flatMap((s) => s.exercises);
const byId = (id: string) => all.find((ex) => ex.id === id)!;

/** As many as a long pack has: the fixture four times, with ids of their own. */
const many = [0, 1, 2, 3].flatMap((n) =>
  all.map((ex) => ({ ...ex, id: String.fromCharCode(ex.id.charCodeAt(0) + 5 * n) + ex.id.slice(1) })),
);
const total = many.flatMap(itemsOf).length;

/** The item's share of answers to the whole exercise. */
const share = (item: Item, whole: Answers): Answers =>
  Object.fromEntries(slots(item.part).map((s, i) => [s.key, whole[item.keys[i]] ?? '']));

describe('the items of an exercise', () => {
  it('have every slot exactly once, in order', () => {
    for (const ex of all) expect(itemsOf(ex).flatMap((i) => i.keys), ex.id).toEqual(slots(ex).map((s) => s.key));
  });

  it('are graded as the whole exercise is, with the same solution', () => {
    const wrong = (ex: Exercise): Answers => Object.fromEntries(slots(ex).map((s) => [s.key, '0']));
    for (const ex of all) {
      for (const answers of [solution(ex), wrong(ex), {}]) {
        const whole = new Map(grade(ex, answers).map((r) => [r.key, r]));
        for (const item of itemsOf(ex)) {
          const got = grade(item.part, share(item, answers)).map((r, i) => ({ ...r, key: item.keys[i] }));
          expect(got, ex.id).toEqual(item.keys.map((k) => whole.get(k)));
        }
      }
      for (const item of itemsOf(ex)) {
        slots(item.part).forEach((s, i) =>
          expect(solutionText(item.part, s.key, 'de-CH')).toBe(solutionText(ex, item.keys[i], 'de-CH')),
        );
      }
    }
  });

  it('are one question, statement, row, field or sentence each', () => {
    const count = (id: string) => itemsOf(byId(id)).length;
    expect([count('A1'), count('A3'), count('B2'), count('D1'), count('A5')]).toEqual([5, 8, 11, 4, 1]);
    // A row with four columns is one item of four points.
    const row = itemsOf(byId('B2'))[3];
    expect([row.keys, maxPoints(row.part)]).toEqual([['r3c0', 'r3c1', 'r3c2', 'r3c3'], 4]);
    expect(row.prompt).toBeTruthy();
    expect(itemsOf(byId('D1'))[0].part.lead).toBe(byId('D1').lead);
  });

  it('leave out an exercise whose id is there twice', () => {
    expect(drawRound([byId('A3'), byId('A3')], new Map(), 100, 'x')).toHaveLength(8);
  });
});

describe('the sentences of a gap text', () => {
  it('lose nothing and have a gap each', () => {
    for (const ex of all) {
      if (ex.kind !== 'cloze') continue;
      const parts = sentences(ex.text);
      expect(parts.join('')).toBe(ex.text);
      expect(parts.length).toBeGreaterThan(1);
      for (const p of parts) expect(clozeGaps(p).length, p).toBeGreaterThan(0);
    }
  });

  it('end at a full stop, not at short forms, dates and numbers', () => {
    expect(sentences('Das gilt z. B. für [[A]]. Nach Art. 5 gilt [[B]]! Am 1. Januar kommt [[C]].')).toEqual([
      'Das gilt z. B. für [[A]]. ',
      'Nach Art. 5 gilt [[B]]! ',
      'Am 1. Januar kommt [[C]].',
    ]);
  });

  it('keep a sentence without a gap with the next one, and the last with the one before', () => {
    expect(sentences('Anna has a car. It costs [[A]]. She pays [[B]]. That is all.')).toEqual([
      'Anna has a car. It costs [[A]]. ',
      'She pays [[B]]. That is all.',
    ]);
  });

  it('do not cut through bold text or a gap', () => {
    expect(sentences('**One [[A]]. Two** [[B]]. Three [[C. D]] end.')).toEqual([
      '**One [[A]]. Two** [[B]]. ',
      'Three [[C. D]] end.',
    ]);
  });

  it('end with the line', () => {
    expect(sentences('- the [[A]]\n- the [[B]]')).toEqual(['- the [[A]]\n', '- the [[B]]']);
  });
});

describe('a round', () => {
  const checked = (ex: Exercise, got: (key: string) => number | null): [string, SavedExercise] => [
    ex.id,
    {
      answers: {},
      checked: Object.fromEntries(
        slots(ex).flatMap(({ key }) => {
          const n = got(key);
          return n === null ? [] : [[key, { got: n, answer: 'x' }]];
        }),
      ),
    },
  ];
  const keys = (items: Item[]) => items.map((i) => `${i.ex.id}/${i.keys[0]}`).sort();

  it('takes mistakes first, then what was not checked, then the rest', () => {
    const [tf, mc] = [byId('A3'), byId('A1')];
    const saved = new Map([
      checked(tf, (k) => (k === 't1' || k === 't6' ? 0 : 1)),
      checked(mc, (k) => (k === 'q2' ? null : 1)),
    ]);
    const draw = (n: number) => keys(drawRound([tf, mc], saved, n, 'x'));
    // Also a short round has something new.
    expect(draw(2)).toHaveLength(2);
    expect(draw(2)).toContain('A1/q2');
    expect(draw(3)).toEqual(['A1/q2', 'A3/t1', 'A3/t6']);
    expect(draw(5)).toEqual(expect.arrayContaining(['A1/q2', 'A3/t1', 'A3/t6']));
    expect(draw(100)).toHaveLength(13);
  });

  /** How many mistakes, new and right ones a round of `size` has. */
  const mix = (mistakes: number, right: number, size: number) => {
    const items = many.flatMap(itemsOf);
    const answered = new Map<string, SavedExercise>();
    items.slice(0, mistakes + right).forEach((item, i) => {
      const was = answered.get(item.ex.id) ?? { answers: {}, checked: {} };
      slots(item.part).forEach((slot, k) => {
        was.checked[item.keys[k]] = { got: i < mistakes ? 0 : slot.points, answer: 'x' };
      });
      answered.set(item.ex.id, was);
    });
    const count = [0, 0, 0];
    for (const item of drawRound(many, answered, size, 'x')) {
      const place = items.findIndex((o) => o.ex.id === item.ex.id && o.keys[0] === item.keys[0]);
      count[place < mistakes ? 0 : place < mistakes + right ? 2 : 1]++;
    }
    return count;
  };

  it('keeps part of a round for what is new', () => {
    expect(mix(12, 28, 10)).toEqual([6, 4, 0]);
    expect(mix(100, 0, 10)).toEqual([6, 4, 0]);
    expect(mix(100, 0, 20)).toEqual([12, 8, 0]);
    expect(mix(100, 0, 1)).toEqual([1, 0, 0]);
  });

  it('gives places nobody needs to the others', () => {
    // Up to six mistakes it is as it would be without the new ones' share.
    expect(mix(6, 0, 10)).toEqual([6, 4, 0]);
    expect(mix(3, 0, 10)).toEqual([3, 7, 0]);
    expect(mix(0, 50, 10)).toEqual([0, 10, 0]);
    expect(total).toBeGreaterThan(150);
    // Two, one and no new ones left.
    expect(mix(100, total - 102, 10)).toEqual([8, 2, 0]);
    expect(mix(3, total - 4, 10)).toEqual([3, 1, 6]);
    expect(mix(100, total - 100, 10)).toEqual([10, 0, 0]);
    expect(mix(0, total, 10)).toEqual([0, 0, 10]);
  });

  it('gets to every question, also when no mistake is ever put right', () => {
    const answered = new Map<string, SavedExercise>();
    const seen = new Set<string>();
    let rounds = 0;
    while (seen.size < total && rounds < 100) {
      for (const item of drawRound(many, answered, 10, `round ${rounds}`)) {
        seen.add(`${item.ex.id}/${item.keys[0]}`);
        const was = answered.get(item.ex.id) ?? { answers: {}, checked: {} };
        for (const key of item.keys) was.checked[key] = { got: 0, answer: 'x' };
        answered.set(item.ex.id, was);
      }
      rounds++;
    }
    expect(seen.size).toBe(total);
    // Four new ones a round, at least.
    expect(rounds).toBeLessThanOrEqual(Math.ceil(total / 4));
  });

  it('counts half right as a mistake, and a row with one wrong cell', () => {
    const [open, row] = [byId('A5'), byId('B2')];
    const saved = new Map([checked(open, () => 1), checked(row, (k) => (k === 'r4c2' ? 0 : 1))]);
    expect(keys(drawRound([open, row], saved, 2, 'x'))).toEqual(['A5/self', 'B2/r4c0']);
  });

  it('mixes the exercises, with the items of one in their order', () => {
    const ids = (seed: string) => drawRound(all, new Map(), 20, seed).map((i) => `${i.ex.id}/${i.keys[0]}`);
    expect(ids('a')).toEqual(ids('a'));
    expect(ids('a')).not.toEqual(ids('b'));
    for (const seed of ['a', 'b', 'c']) {
      const round = drawRound(all, new Map(), 40, seed);
      expect(new Set(round.map((i) => i.ex.id)).size).toBeGreaterThan(8);
      for (const ex of all) {
        const order = itemsOf(ex).map((i) => i.keys[0]);
        const at = round.filter((i) => i.ex.id === ex.id).map((i) => order.indexOf(i.keys[0]));
        expect(at).toEqual([...at].sort((a, b) => a - b));
      }
    }
  });

  it('knows when an exercise comes up again: its explanation has the other answers', () => {
    const round = drawRound([byId('D1'), byId('D2')], new Map(), 8, 'x');
    for (const id of ['D1', 'D2']) {
      const last = round.map((i) => i.ex.id).lastIndexOf(id);
      round.forEach((item, at) => item.ex.id === id && expect(moreToCome(round, at)).toBe(at < last));
    }
  });
});
