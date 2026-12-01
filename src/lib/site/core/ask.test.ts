import { describe, expect, it } from 'vitest';

import { chooseQuestions, pickQuestions, planQuestion, readChoice, readPick, readPlan } from './ask';
import { passages, type Source } from './condense';
import { newItem, type Item } from './items';

const item = (name: string, fields: Partial<Item> = {}) =>
  newItem({ kind: 'file', group: 'Week 1', title: name, url: `https://school.example/${name}?token=topsecret`, type: 'pdf', ...fields });
const size = (x: unknown) => new TextEncoder().encode(JSON.stringify(x)).length;
const LINKS = 'See [Gears](https://school.example/a.pdf?sesskey=topsecret), <https://x.example/?t=topsecret> and HTTP://y.example/topsecret';

describe('questions', () => {
  it('about what to do have only the user’s words and the site', () => {
    const before = Array.from({ length: 30 }, (_, i) => `${i}`);
    expect(planQuestion(' Brakes ', ['', ...before], 'school.example', true, false)).toEqual({
      kind: 'plan',
      now: 'Brakes',
      before: before.slice(-10),
      host: 'school.example',
      part: true,
      searched: false,
    });
    // Within Prep's 4000 bytes, and not cut in the middle of a character.
    expect(planQuestion('🚲'.repeat(3000), [], '', true, true)).toMatchObject({ now: '🚲'.repeat(1000) });
  });

  it('about items have no address', () => {
    const items = [item('a.pdf', { title: 'Gears' }), item('Page', { kind: 'page', type: 'md', group: 'Page' })];
    const [asked, ...more] = chooseQuestions('x', items, new Map([[items[1]!.id, LINKS]]));
    expect([more, asked!.ids]).toEqual([[], items.map((i) => i.id)]);
    expect(asked!.question).toEqual({
      kind: 'choose',
      wants: 'x',
      items: [
        { n: 1, name: 'Gears.pdf (Gears)', kind: 'pdf', section: 'Week 1', note: '' },
        { n: 2, name: 'Page', kind: 'page', section: '', note: 'See [Gears], and' },
      ],
    });
  });

  it('about many items leave none out, and stay within what Prep takes', () => {
    const items = Array.from({ length: 2500 }, (_, i) => item(`${i}`, { group: '漢'.repeat(400) }));
    const asked = chooseQuestions('x', items, new Map());
    expect(asked.flatMap((a) => a.ids)).toEqual(items.map((i) => i.id));
    expect(Math.max(...asked.map((a) => size(a.question)))).toBeLessThan(400_000);
    expect(chooseQuestions('x', [], new Map())).toEqual([]);
  });

  it('about passages leave none out either, and have no address', () => {
    const page = (id: string, text: string): Source => ({ id, title: `Page ${id}`, url: 'https://school.example/?key=topsecret', text });
    const sources = [page('a', `One\n\n\`\`\`\n${LINKS}\n\`\`\``), ...['b', 'c', 'd'].map((id) => page(id, `${id}漢 `.repeat(9000).replace(/(.{900})/g, '$1\n\n')))];
    const { passages: all } = passages(sources);
    const asked = pickQuestions('x', sources, all);
    expect(asked.length).toBeGreaterThan(1);
    expect(asked.flatMap((a) => [...a.numbers])).toEqual(all.map((p) => p.n));
    expect(JSON.stringify(asked.map((a) => a.question))).not.toContain('topsecret');
    expect(Math.max(...asked.map((a) => size(a.question)))).toBeLessThan(500_000);
    const [first] = asked;
    const { question } = first!;
    expect(question.kind === 'pick' && question.pages[0]).toEqual({ page: 1, title: 'Page a', passages: [[1, 'One'], [2, expect.any(String)]] });
    expect(first!.pages[0]).toBe('a');
  });
});

describe('an answer', () => {
  const plan = { kind: 'plan', do: 'search', whole: true, find: 'brakes', wants: 'Brakes', title: 'Brakes', text: 'I look.' };
  const { kind: _, ...read } = plan;

  it('is taken when it is whole', () => {
    expect(readPlan({ ...plan, url: 'https://evil.example' })).toEqual(read);
    expect(readPlan({ ...plan, do: 'talk', wants: '' }).do).toBe('talk');
    expect(readChoice({ kind: 'choose', include: [2, 1] }, ['a', 'b'])).toEqual(['b', 'a']);
    expect(readPick({ kind: 'pick', keep: [5], order: [2] }, ['a', 'b'], new Set([5, 6]))).toEqual({ keep: [5], order: ['b'] });
  });

  it.each([null, [], {}, { ...plan, kind: 'choose' }, { ...plan, do: 'open' }, { ...plan, wants: '' }, { ...plan, text: '' }, { ...plan, whole: 1 }])(
    'that plans something else is refused: %j',
    (x) => expect(() => readPlan(x)).toThrow(),
  );

  it('that names something else is refused', () => {
    for (const include of [[0], [3], [1, 1], ['1'], null]) expect(() => readChoice({ kind: 'choose', include }, ['a', 'b'])).toThrow();
    for (const [keep, order] of [[[7], []], [[5, 5], []], [[5], [3]], [[5], undefined], [undefined, []]]) {
      expect(() => readPick({ kind: 'pick', keep, order }, ['a', 'b'], new Set([5, 6]))).toThrow();
    }
    expect(() => readChoice({ kind: 'pick', include: [1] }, ['a'])).toThrow();
  });
});
