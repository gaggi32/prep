import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it } from 'vitest';

import { fingerprint } from '@/lib/pack/fingerprint';
import { exercise, exercisesSchema, type Exercise } from '@/lib/pack/schema';

import { useDb } from './db';
import { loadPractice, resetExercises, saveAnswers, saveCheck } from './practice';
import { testDb } from './testDb';

let raw: ReturnType<typeof testDb>['raw'];

beforeEach(() => {
  const t = testDb();
  raw = t.raw;
  useDb(t);
  for (const id of ['p', 'q'])
    raw
      .prepare(
        `INSERT INTO packs (id, slug, dir_name, title, language, status, created_at, updated_at)
         VALUES (?, ?, ?, 'P', 'de-CH', 'ready', 'n', 'n')`,
      )
      .run(id, id, id);
});

const ex = (id: string, q = 'What?') =>
  exercise.parse({ id, title: 'T', kind: 'mc', questions: [{ q, options: ['a', 'b', 'c', 'd'], answer: 1 }] });
const file = (exercises: Exercise[] = [ex('A1'), ex('A2'), ex('A3')]) => ({
  format: 'prep-exercises' as const,
  version: 1 as const,
  language: 'en-GB',
  title: 'T',
  sections: [{ id: 'A', title: 'S', exercises }],
});

const result = (key: string, got: number) => ({ key, got, max: 1, answered: true });
const attempts = () => (raw.prepare('SELECT COUNT(*) AS n FROM attempts').get() as { n: number }).n;

describe('practice', () => {
  it('keeps answers that are not checked yet', async () => {
    await saveAnswers('p', ex('A1'), { q0: '1', text: 'It\'s "so" 🙂\n\\' });
    await saveAnswers('p', ex('A1'), { q0: '2', text: 'It\'s "so" 🙂\n\\' });
    await saveAnswers('q', ex('A1'), { q0: '0' });
    expect(await loadPractice('p', file())).toEqual(
      new Map([['A1', { answers: { q0: '2', text: 'It\'s "so" 🙂\n\\' }, checked: {} }]]),
    );
  });

  it('counts the latest attempt of each slot and keeps the ones before', async () => {
    await saveCheck('p', ex('A1'), [result('q0', 0), result('q1', 1)], { q0: '1', q1: '2' });
    await saveCheck('p', ex('A1'), [result('q0', 1)], { q0: '3' });
    expect((await loadPractice('p', file())).get('A1')).toEqual({
      // The slot that was not checked again keeps its answer.
      answers: { q0: '3', q1: '2' },
      checked: { q0: { got: 1, answer: '3' }, q1: { got: 1, answer: '2' } },
    });
    expect(attempts()).toBe(3);
    expect(await loadPractice('q', file())).toEqual(new Map());
  });

  it('an answer checked while empty is gone, the others stay', async () => {
    await saveCheck('p', ex('A1'), [result('q0', 1), result('q1', 1)], { q0: '1', q1: '2' });
    await saveCheck('p', ex('A1'), [result('q0', 0)], { q0: '' });
    expect((await loadPractice('p', file())).get('A1')).toEqual({
      answers: { q1: '2' },
      checked: { q0: { got: 0, answer: '' }, q1: { got: 1, answer: '2' } },
    });
  });

  it('an answer changed after the check is kept beside the checked one', async () => {
    await saveCheck('p', ex('A1'), [result('q0', 0)], { q0: '1' });
    await saveAnswers('p', ex('A1'), { q0: '2' });
    expect((await loadPractice('p', file())).get('A1')).toEqual({ answers: { q0: '2' }, checked: { q0: { got: 0, answer: '1' } } });
  });

  it('a reset starts over but keeps the attempts', async () => {
    await saveCheck('p', ex('A1'), [result('q0', 0)], { q0: '1' });
    await saveCheck('p', ex('A2'), [result('q0', 1)], { q0: '1' });
    await resetExercises('p', ['A1', 'A3']);
    const empty = { answers: {}, checked: {} };
    const after = await loadPractice('p', file());
    expect([after.get('A1'), after.get('A3')]).toEqual([empty, empty]);
    expect(after.get('A2')?.checked).toEqual({ q0: { got: 1, answer: '1' } });
    expect(attempts()).toBe(2);
    // Saving answers doesn't bring the old result back; a new check counts.
    await saveAnswers('p', ex('A1'), { q0: '3' });
    expect((await loadPractice('p', file())).get('A1')).toEqual({ answers: { q0: '3' }, checked: {} });
    await saveCheck('p', ex('A1'), [result('q0', 1)], { q0: '2' });
    expect((await loadPractice('p', file())).get('A1')?.checked).toEqual({ q0: { got: 1, answer: '2' } });
  });

  it('reads what was saved without waiting for it', async () => {
    void saveAnswers('p', ex('A1'), { q0: '1' });
    void saveAnswers('p', ex('A1'), { q0: '2' });
    expect((await loadPractice('p', file())).get('A1')?.answers).toEqual({ q0: '2' });
  });

  it('a failed save is reported and holds nothing up', async () => {
    await expect(saveAnswers('no such pack', ex('A1'), {})).rejects.toThrow();
    await saveAnswers('p', ex('A1'), { q0: '1' });
    expect((await loadPractice('p', file())).size).toBe(1);
  });

  it('a row it can not read counts as empty', async () => {
    raw.prepare(`INSERT INTO practice VALUES ('p', 'A1', '{"v":9}'), ('p', 'A2', 'x')`).run();
    expect([...(await loadPractice('p', file())).values()]).toEqual([
      { answers: {}, checked: {} },
      { answers: {}, checked: {} },
    ]);
  });

  it('a changed exercise starts over', async () => {
    const changed = ex('A1', 'What else?');
    await saveCheck('p', ex('A1'), [result('q0', 1)], { q0: '1' });
    await saveCheck('p', ex('A2'), [result('q0', 1)], { q0: '1' });
    const after = await loadPractice('p', file([changed, ex('A2')]));
    expect(after.get('A1')).toBeUndefined();
    expect(after.get('A2')?.checked).toEqual({ q0: { got: 1, answer: '1' } });
    // Undone before anything was saved for the new one: all of it is back.
    expect((await loadPractice('p', file())).get('A1')?.checked).toEqual({ q0: { got: 1, answer: '1' } });

    await saveAnswers('p', changed, { q0: '2' });
    expect((await loadPractice('p', file([changed]))).get('A1')).toEqual({ answers: { q0: '2' }, checked: {} });
    await saveCheck('p', changed, [result('q0', 0)], { q0: '3' });
    expect((await loadPractice('p', file([changed]))).get('A1')?.checked).toEqual({ q0: { got: 0, answer: '3' } });
    expect((await loadPractice('p', file())).get('A1')).toBeUndefined();
    expect(attempts()).toBe(3);
  });

  it('a check of a changed exercise does not keep the other slots', async () => {
    const changed = ex('A1', 'What else?');
    await saveCheck('p', ex('A1'), [result('q0', 1), result('q1', 1)], { q0: '1', q1: '2' });
    await saveCheck('p', changed, [result('q0', 0)], { q0: '3' });
    expect((await loadPractice('p', file([changed]))).get('A1')).toEqual({
      answers: { q0: '3' },
      checked: { q0: { got: 0, answer: '3' } },
    });
  });

  it('what was saved before there were fingerprints counts', async () => {
    raw.prepare(`INSERT INTO practice VALUES ('p', 'A1', '{"v":1,"answers":{"q0":"1"},"since":0}')`).run();
    expect((await loadPractice('p', file())).get('A1')?.answers).toEqual({ q0: '1' });
    await saveAnswers('p', ex('A1'), { q0: '2' });
    expect((await loadPractice('p', file([ex('A1', 'What else?')]))).get('A1')).toBeUndefined();
  });
});

describe('fingerprint', () => {
  it('goes by the questions and the answers, not by what explains them', () => {
    const print = fingerprint(ex('A1'));
    expect(fingerprint({ ...ex('A1'), title: 'Other', hint: 'h', explain: 'e', objectives: ['LZ1'] })).toBe(print);
    expect(fingerprint({ ...ex('A1'), lead: 'Another case' })).not.toBe(print);
    expect(fingerprint(ex('A1', 'What else?'))).not.toBe(print);
    const { kind, ...rest } = ex('A1');
    expect(fingerprint({ ...rest, kind } as Exercise)).toBe(print);
  });

  it('is the same in every version of Prep', () => {
    // Another value here means that everyone's scores are lost.
    const path = new URL('../../../fixtures/bicycles/out/exercises.json', import.meta.url);
    const all = exercisesSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).sections.flatMap((s) => s.exercises);
    const first = (kind: Exercise['kind']) => all.find((e) => e.kind === kind);
    const prints = (['mc', 'tf', 'table', 'form', 'cloze', 'open'] as const).map((kind) => {
      const found = first(kind);
      return found ? fingerprint(found) : null;
    });
    expect(prints).toMatchInlineSnapshot(`
      [
        "12ignm9zdu2",
        "vdzhd4s1yo",
        "qd4c50zpwg",
        "mfs49k6db2",
        "1lb3fz9gcum",
        "s8vkbatxcu",
      ]
    `);
    expect(new Set(all.map(fingerprint)).size).toBe(all.length);
  });
});
