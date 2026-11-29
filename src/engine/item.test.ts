// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { maxPoints, solution, type Answers } from '@/lib/pack/grade';
import { uiWords } from '@/lib/pack/language';
import { exercisesSchema } from '@/lib/pack/schema';

import { ItemView, type ItemOptions } from './item';
import { itemsOf, type Item } from './items';
import { fillCard, input } from './testFill';

const file = exercisesSchema.parse(JSON.parse(readFileSync('fixtures/bicycles/out/exercises.json', 'utf8')));
const all = file.sections.flatMap((s) => s.exercises);
const items = (id: string) => itemsOf(all.find((ex) => ex.id === id)!);

const onCheck = vi.fn<ItemOptions['onCheck']>();
const onNext = vi.fn<ItemOptions['onNext']>();

function show(item: Item, options: Partial<ItemOptions> = {}): ItemView {
  const view = new ItemView(item, {
    words: uiWords('de-CH'), language: 'de-CH', seed: 'x', examMode: false, explain: true, onCheck, onNext, ...options,
  });
  document.body.replaceChildren(view.el);
  return view;
}

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector<T>(sel)!;
const solved = () => $('.ex-card').classList.contains('is-solved');
const main = () => $('.ex-foot .ex-btn--main');
const showSolution = () => $('.ex-foot .ex-btn:not(.ex-btn--main)');

beforeEach(() => {
  onCheck.mockReset();
  onNext.mockReset();
});

describe('an item', () => {
  it('of every exercise gets full marks with its solution, saved as the whole exercise has it', () => {
    for (const ex of all) {
      const answers: Answers = {};
      let points = 0;
      onNext.mockReset();
      for (const item of itemsOf(ex)) {
        onCheck.mockReset();
        const view = show(item);
        if (ex.kind === 'open') {
          input($('textarea'), 'meine Antwort');
          view.enter();
          $('[data-grade="2"]').click();
        } else {
          fillCard(view.el, item.part, solution(item.part));
          view.enter();
        }
        expect(onCheck, ex.id).toHaveBeenCalledTimes(1);
        const [results, given] = onCheck.mock.calls[0];
        expect(results.map((r) => r.key)).toEqual(item.keys);
        points += results.reduce((n, r) => n + r.got, 0);
        Object.assign(answers, given);
        expect($('.ex-result').textContent).toMatch(/^✓ /);
        expect(document.activeElement).toBe(main());
        view.enter();
      }
      expect(points, ex.id).toBe(maxPoints(ex));
      expect(answers, ex.id).toEqual(ex.kind === 'open' ? { self: '2', text: 'meine Antwort' } : solution(ex));
      expect(onNext).toHaveBeenCalledTimes(itemsOf(ex).length);
    }
  });

  it('shows what is wrong, the solution and the explanation, and is done', () => {
    const view = show(items('D1')[0]);
    expect(main().textContent).toBe('Prüfen');
    input($('.ex-input'), '1');
    view.enter();
    expect($('.ex-input').dataset.mark).toBe('wrong');
    expect($('.ex-result').textContent).toBe('✗ 0 / 1 richtig');
    expect($('.ex-card').dataset.tone).toBe('wrong');
    expect(solved()).toBe(true);
    expect($('.ex-sol').textContent).toMatch(/^✓ /);
    expect($('.ex-explain')).not.toBeNull();
    expect($<HTMLInputElement>('.ex-input').disabled).toBe(true);
    expect([main().textContent, showSolution().hidden]).toEqual(['Weiter', true]);
    main().click();
    expect([onCheck.mock.calls.length, onNext.mock.calls.length]).toEqual([1, 1]);
  });

  it('keeps the explanation back while it would give away a later answer', () => {
    show(items('D1')[0], { explain: false });
    expect($('.ex-explain')).toBeNull();
  });

  it('is not checked by Enter while it is empty, but by a click', () => {
    const view = show(items('D1')[1]);
    view.enter();
    expect(onCheck).not.toHaveBeenCalled();
    expect(document.activeElement).toBe($('.ex-input'));
    main().click();
    // Saved as empty, so an earlier answer goes.
    expect(onCheck.mock.calls[0][1]).toEqual({ f1: '' });
  });

  it('saves nothing when only its solution was looked at', () => {
    const view = show(items('A1')[0]);
    showSolution().click();
    expect([solved(), $('.ex-result').textContent]).toEqual([true, '']);
    view.enter();
    expect([onCheck.mock.calls.length, onNext.mock.calls.length]).toEqual([0, 1]);
  });

  it('has no solution to look at in exam mode', () => {
    show(items('A1')[0], { examMode: true });
    expect(showSolution().hidden).toBe(true);
  });

  it('that is open waits for the grade, which counts once', () => {
    const view = show(items('A5')[0]);
    view.enter();
    expect(solved()).toBe(false);
    main().click();
    expect([solved(), $('.ex-foot').hidden]).toEqual([true, true]);
    // Not on a grade: Enter again must not give full marks.
    expect(document.activeElement).toBe($('.ex-self'));
    view.enter();
    expect([onCheck.mock.calls.length, onNext.mock.calls.length]).toEqual([0, 0]);
    expect(view.gradeSelf('1')).toBe(true);
    expect(view.gradeSelf('2')).toBe(false);
    $('[data-grade="2"]').click();
    expect(onCheck).toHaveBeenCalledTimes(1);
    // Nothing was written, so what was written before stays.
    expect(onCheck.mock.calls[0][1]).toEqual({ self: '1' });
    expect([$('.ex-result').textContent, $('.ex-foot').hidden]).toEqual(['✗ 1 / 2 richtig', false]);
  });

  it('has a table row under its label, a list per column', () => {
    show(items('B2')[0]);
    expect($('.ex-q__text').textContent).toBeTruthy();
    expect(document.querySelectorAll('select')).toHaveLength(4);
    expect($('table')).toBeNull();
  });
});
