// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { maxPoints, solution, type Answers } from '@/lib/pack/grade';
import type { SavedExercise } from '@/lib/pack/results';
import { exercisesSchema, type Exercise, type ExercisesFile } from '@/lib/pack/schema';

import { shuffled } from './dom';
import { Engine, type EngineOptions } from './engine';
import { fillCard, input } from './testFill';

// From the project's folder: in this environment import.meta.url is not a file.
const fixture = exercisesSchema.parse(
  JSON.parse(readFileSync('fixtures/bicycles/out/exercises.json', 'utf8')),
);
const all = fixture.sections.flatMap((s) => s.exercises);
const points = all.reduce((n, ex) => n + maxPoints(ex), 0);

let root: HTMLElement;

function mount(options: Partial<EngineOptions> = {}, file: ExercisesFile = fixture): Engine {
  return new Engine(root, file, {
    language: file.language, seed: 'x', examMode: false, saved: new Map(), motion: () => 'off', ...options,
  });
}

beforeEach(() => {
  root = document.createElement('div');
  document.body.replaceChildren(root);
});

const $ = <T extends HTMLElement = HTMLElement>(sel: string, from: ParentNode = root) => from.querySelector<T>(sel)!;
const $$ = <T extends HTMLElement = HTMLElement>(sel: string, from: ParentNode = root) => [...from.querySelectorAll<T>(sel)];
const card = (id: string) => $(`[data-ex="${id}"]`);
const press = (id: string, what: string) => $(`[data-do="${what}"]`, card(id)).click();
const score = () => $('.ex-score').textContent;

const fill = (ex: Exercise, answers: Answers) => fillCard(card(ex.id), ex, answers);

describe('asking about an exercise', () => {
  it('has a button only where something answers', () => {
    mount();
    expect($$('[data-do="ask"]')).toHaveLength(0);
    const onAsk = vi.fn<NonNullable<EngineOptions['onAsk']>>();
    mount({ onAsk });
    expect($$('[data-do="ask"]')).toHaveLength(all.length);
    press(all[1].id, 'ask');
    expect(onAsk.mock.calls).toEqual([[all[1]]]);
  });
});

describe('the exercises of the fixture', () => {
  it('show a card each, every one full marks with its solution', () => {
    const onCheck = vi.fn<NonNullable<EngineOptions['onCheck']>>();
    const perfect: string[] = [];
    mount({ onCheck, onPerfectSection: (id) => perfect.push(id) });
    expect($$('.ex-card').map((c) => c.dataset.ex)).toEqual(all.map((ex) => ex.id));
    expect(all).toHaveLength(15);
    expect(score()).toBe('0 / 0 Punkte · 0/15 Aufgaben geprüft');

    for (const ex of all) {
      if (ex.kind === 'open') {
        press(ex.id, 'solution');
        $('[data-grade="2"]', card(ex.id)).click();
      } else {
        fill(ex, solution(ex));
        press(ex.id, 'check');
        expect($$('[data-mark="right"]', card(ex.id)), ex.id).toHaveLength(maxPoints(ex));
      }
      expect($('.ex-result', card(ex.id)).textContent, ex.id).toBe(`${maxPoints(ex)} / ${maxPoints(ex)} richtig`);
      expect(card(ex.id).dataset.tone).toBe('right');
    }
    expect($$('[data-mark="wrong"]')).toEqual([]);
    expect(score()).toBe(`${points} / ${points} Punkte · 15/15 Aufgaben geprüft`);
    expect($('.ex-meter__fill').style.width).toBe('100%');
    expect(onCheck).toHaveBeenCalledTimes(15);
    expect(perfect).toEqual(fixture.sections.map((s) => s.id));
  });

  it('give nothing for empty cards', () => {
    mount();
    for (const ex of all) if (ex.kind !== 'open') press(ex.id, 'check');
    const checked = all.filter((ex) => ex.kind !== 'open');
    expect(score()).toBe(`0 / ${checked.reduce((n, ex) => n + maxPoints(ex), 0)} Punkte · ${checked.length}/15 Aufgaben geprüft`);
    expect($$('[data-mark="right"]')).toEqual([]);
    expect($$('.ex-card[data-tone="wrong"]')).toHaveLength(checked.length);
  });

  it('show every solution, in the numbers of the language', () => {
    mount();
    const form = all.find((ex) => ex.kind === 'form' && ex.fields.some((f) => f.type === 'number' && f.answer === 62.5))!;
    expect($$('.ex-sol', card(form.id)).map((s) => s.textContent)).toContain('✓ 62,5 %');
    expect($$('.is-solution')).toHaveLength(
      all.reduce((n, ex) => n + (ex.kind === 'mc' || ex.kind === 'tf' ? maxPoints(ex) : 0), 0),
    );
    mount({ language: 'en-GB' });
    expect($$('.ex-sol', card(form.id)).map((s) => s.textContent)).toContain('✓ 62.5 %');
    expect($('[data-do="check"]').textContent).toBe('Check');
  });
});

/** A small file with one exercise of some kinds. */
const small = exercisesSchema.parse({
  format: 'prep-exercises', version: 1, language: 'en-GB', title: 'T',
  sections: [
    {
      id: 'A', title: 'First',
      exercises: [
        {
          id: 'A1', kind: 'tf', title: '<b>x</b>', lead: '<img src=x> **bold**',
          items: [{ statement: 's1', answer: true }, { statement: 's2', answer: false, fix: 'no' }],
        },
        { id: 'A2', kind: 'cloze', title: 'c', bank: ['b', 'z', 'a', 'b'], text: 'x **y [[b]] z** [[a]].\nend' },
      ],
    },
    {
      id: 'B', title: 'Second',
      exercises: [{ id: 'B1', kind: 'open', title: 'o', question: 'q?', model: 'm', rubric: ['r1', 'r2'] }],
    },
  ],
});

const tfAnswer = (id: string, row: number, value: boolean) => {
  const radio = $<HTMLInputElement>(`input[value="${value}"]`, $$('.ex-tf', card(id))[row]);
  radio.checked = true;
  radio.dispatchEvent(new Event('input', { bubbles: true }));
};
const marks = (id: string) => $$('.ex-tf', card(id)).map((r) => r.dataset.mark);

describe('a card', () => {
  it('keeps a mark only while the checked answer is there', () => {
    const onAnswers = vi.fn<NonNullable<EngineOptions['onAnswers']>>();
    mount({ onAnswers }, small);
    tfAnswer('A1', 0, true);
    tfAnswer('A1', 1, true);
    press('A1', 'check');
    expect(marks('A1')).toEqual(['right', 'wrong']);
    tfAnswer('A1', 1, false);
    expect(marks('A1')).toEqual(['right', undefined]);
    // The result counts until the next Check.
    expect($('.ex-result', card('A1')).textContent).toBe('1 / 2 correct');
    expect(onAnswers).toHaveBeenLastCalledWith(small.sections[0].exercises[0], { t0: 'true', t1: 'false' });
    press('A1', 'check');
    expect(marks('A1')).toEqual(['right', 'right']);
  });

  it('starts over with Reset, the solution hidden again', () => {
    const onReset = vi.fn();
    mount({ onReset }, small);
    tfAnswer('A1', 0, true);
    press('A1', 'check');
    press('A1', 'solution');
    expect(card('A1').classList.contains('is-solved')).toBe(true);
    press('A1', 'reset');
    expect(onReset).toHaveBeenCalledExactlyOnceWith(['A1']);
    expect(card('A1').classList.contains('is-solved')).toBe(false);
    expect($$('input:checked, [data-mark]', card('A1'))).toEqual([]);
    expect($('.ex-result', card('A1')).textContent).toBe('');
    expect(score()).toBe('0 / 0 points · 0/3 exercises checked');
  });

  it('puts gaps into formatted text, with the bank in alphabetical order', () => {
    mount({}, small);
    const [first, second] = $$<HTMLSelectElement>('select', card('A2'));
    expect(first.closest('strong')).not.toBeNull();
    expect(second.closest('strong')).toBeNull();
    expect([...first.options].map((o) => o.value)).toEqual(['', 'a', 'b', 'z']);
    expect($('.ex-cloze', card('A2')).textContent).not.toMatch(/[[\]]/);
  });

  it('never makes HTML from the texts of a pack', () => {
    mount({}, small);
    expect($$('img, b')).toEqual([]);
    expect($('h3', card('A1')).textContent).toBe('A1 · <b>x</b>');
    expect($('.ex-lead strong').textContent).toBe('bold');
  });

  it('grades an open question by the student and keeps their words', () => {
    const onCheck = vi.fn<NonNullable<EngineOptions['onCheck']>>();
    mount({ onCheck }, small);
    expect($('[data-do="check"]', card('B1'))).toBeNull();
    input($<HTMLTextAreaElement>('textarea', card('B1')), 'mine');
    $('[data-grade="1"]', card('B1')).click();
    expect(onCheck.mock.calls[0].slice(1)).toEqual([
      [{ key: 'self', got: 1, max: 2, answered: true }],
      { text: 'mine', self: '1' },
    ]);
    expect(card('B1').dataset.tone).toBe('partly');
    expect($('[data-grade="1"]', card('B1')).getAttribute('aria-pressed')).toBe('true');
  });
});

describe('what was saved', () => {
  const saved = new Map<string, SavedExercise>([
    ['A1', { answers: { t0: 'true', t1: 'false' }, checked: { t0: { got: 1, answer: 'true' }, t1: { got: 0, answer: 'true' } } }],
    ['A2', { answers: { g0: 'gone', g1: 'a' }, checked: { g1: { got: 1, answer: 'a' } } }],
    ['B1', { answers: { text: 'mine', self: '0' }, checked: { self: { got: 0, answer: '0' } } }],
  ]);

  it('is shown again', () => {
    mount({ saved }, small);
    expect(marks('A1')).toEqual(['right', undefined]);
    // An option that is gone is not chosen. One of the two gaps was checked (in the overlay).
    expect($$<HTMLSelectElement>('select', card('A2')).map((s) => [s.value, s.dataset.mark])).toEqual([['', undefined], ['a', 'right']]);
    expect($<HTMLTextAreaElement>('textarea', card('B1')).value).toBe('mine');
    expect(score()).toBe('2 / 5 points · 2/3 exercises checked');
  });

  it('is taken over later, except in the card in use', () => {
    const engine = mount({}, small);
    tfAnswer('A1', 0, false);
    $('input', card('A1')).focus();
    engine.load(saved);
    expect($<HTMLInputElement>('input:checked', card('A1')).value).toBe('false');
    expect(card('B1').dataset.tone).toBe('wrong');
  });

  it('is taken over in every card while another window is in front', () => {
    const engine = mount({}, small);
    tfAnswer('A1', 0, false);
    $('input', card('A1')).focus();
    const behind = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    engine.load(saved);
    behind.mockRestore();
    expect($<HTMLInputElement>('input:checked', card('A1')).value).toBe('true');
    expect(card('A1').dataset.tone).not.toBe('none');
  });

  it('can be filtered; a card stays while it is worked on', () => {
    const engine = mount({ saved }, small);
    const visible = () => $$('.ex-card').filter((c) => !c.hidden).map((c) => c.dataset.ex);
    expect(engine.setFilter('unchecked')).toBe(1);
    expect(visible()).toEqual(['A2']);
    expect($$('.ex-section').map((s) => s.hidden)).toEqual([false, true]);
    expect($$<HTMLButtonElement>('.ex-chip').map((c) => c.disabled)).toEqual([false, true]);
    expect(engine.reveal('A1')).toBe(false);
    expect(engine.setFilter('mistakes')).toBe(2);
    $('[data-grade="2"]', card('B1')).click();
    expect(visible()).toEqual(['A1', 'B1']);
    expect(engine.setFilter('mistakes')).toBe(1);
    expect(engine.setFilter('all')).toBe(3);
    expect(engine.reveal('A1')).toBe(true);
    expect(document.activeElement).toBe(card('A1'));
  });

  it('is all gone after Reset all', () => {
    const onReset = vi.fn();
    mount({ saved, onReset }, small).resetAll();
    expect(onReset).toHaveBeenCalledExactlyOnceWith(['A1', 'A2', 'B1']);
    expect(score()).toBe('0 / 0 points · 0/3 exercises checked');
  });
});

describe('exam mode', () => {
  const locked = (id: string) => $('[data-do="solution"]', card(id)).hidden;
  it('hides the solution until Check; a model answer stays', () => {
    const engine = mount({ examMode: true }, small);
    expect([locked('A1'), locked('A2'), locked('B1')]).toEqual([true, true, false]);
    press('A1', 'check');
    expect([locked('A1'), locked('A2')]).toEqual([false, true]);
    engine.setExam(false);
    press('A2', 'solution');
    engine.setExam(true);
    expect(locked('A2')).toBe(true);
    expect(card('A2').classList.contains('is-solved')).toBe(false);
    press('A1', 'reset');
    expect(locked('A1')).toBe(true);
  });
});

describe('laying out in steps', () => {
  const later = () => $$('.is-later').length;

  it('gets to all of them, and to all at once before a jump or a filter', () => {
    vi.useFakeTimers();
    mount();
    expect(later()).toBe(0);
    mount({ inSteps: true }).setFilter('all');
    expect(later()).toBe(all.length);
    vi.advanceTimersByTime(60);
    expect(later()).toBe(all.length - 4);
    vi.advanceTimersByTime(1000);
    expect(later()).toBe(0);

    Element.prototype.scrollIntoView = () => {};
    mount({ inSteps: true }).reveal(all.at(-1)!.id);
    expect(later()).toBe(0);
    mount({ inSteps: true }).setFilter('unchecked');
    expect(later()).toBe(0);
    mount({ inSteps: true }).destroy();
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });
});

describe('shuffling', () => {
  it('depends on the seed alone and loses nothing', () => {
    const items = [0, 1, 2, 3, 4, 5];
    expect(shuffled(items, 'a')).toEqual(shuffled(items, 'a'));
    expect([...shuffled(items, 'a')].sort()).toEqual(items);
    expect(new Set([...'abcdefgh'].map((s) => shuffled(items, s).join())).size).toBeGreaterThan(5);
  });
  it('keeps the order without a seed', () => {
    mount({ seed: null });
    const mc = all.find((ex) => ex.kind === 'mc')!;
    expect($$<HTMLInputElement>('input', $('[role="radiogroup"]', card(mc.id))).map((r) => r.value)).toEqual(
      mc.kind === 'mc' ? mc.questions[0].options.map((_, i) => String(i)) : [],
    );
  });
});
