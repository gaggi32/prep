// One exercise: its text, its fields, and Check, Show solution and Reset.
//
// A field shows right or wrong only while it holds the answer that was
// checked. Changing it takes its mark away; the result stays until the next
// Check.

import { grade, maxPoints, type Answers, type SlotResult } from '@/lib/pack/grade';
import { resultOf, toneOf, type Checked, type Result, type SavedExercise } from '@/lib/pack/results';
import type { Exercise } from '@/lib/pack/schema';

import { h, rich, uid } from './dom';
import { buildFields, type Control, type FieldContext } from './fields';

export type CardContext = FieldContext & {
  examMode: boolean;
  /** An answer was changed; these are all of the exercise's. */
  onAnswers: (ex: Exercise, answers: Answers) => void;
  onCheck: (ex: Exercise, results: SlotResult[], answers: Answers) => void;
  onReset: (ex: Exercise) => void;
  /** Without it there is no such button, as in the exported HTML. */
  onAsk?: (ex: Exercise) => void;
};

const same = (a: Answers, b: Answers) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};

export class Card {
  readonly el: HTMLElement;
  private readonly body: HTMLElement;
  private readonly solutionBtn: HTMLButtonElement;
  private readonly resultEl: HTMLElement;
  private controls: Control[] = [];
  private checked: Checked = {};
  /** Goes up with every reset, for a new order of the options. */
  private round = 0;

  constructor(
    readonly ex: Exercise,
    private readonly ctx: CardContext,
  ) {
    const { words } = ctx;
    const open = ex.kind === 'open';
    const title = uid();
    this.body = h('div', { class: 'ex-body' });
    this.solutionBtn = h('button', {
      type: 'button',
      class: open ? 'ex-btn ex-btn--main' : 'ex-btn',
      'data-do': 'solution',
      'aria-expanded': 'false',
    });
    this.resultEl = h('span', { class: 'ex-result', role: 'status' });
    const button = (what: string, label: string, main = false) =>
      h('button', { type: 'button', class: main ? 'ex-btn ex-btn--main' : 'ex-btn', 'data-do': what }, label);

    this.el = h(
      'article',
      { class: 'ex-card', 'data-ex': ex.id, 'data-kind': ex.kind, tabindex: '-1', 'aria-labelledby': title },
      h(
        'header',
        { class: 'ex-head' },
        h('h3', { id: title }, h('span', { class: 'ex-id' }, ex.id), ` · ${ex.title}`),
        h('span', { class: 'ex-points' }, words.points(maxPoints(ex))),
      ),
      this.body,
      ex.explain &&
        h(
          'div',
          { class: 'ex-explain' },
          h('strong', { class: 'ex-explain__title' }, words.explanation),
          rich('div', {}, ex.explain),
        ),
      h(
        'footer',
        { class: 'ex-foot' },
        !open && button('check', words.check, true),
        this.solutionBtn,
        button('reset', words.reset),
        !!ctx.onAsk && button('ask', words.ask),
        this.resultEl,
      ),
    );

    // "input" comes from text fields, lists and radio buttons alike.
    this.body.addEventListener('input', () => this.changed());
    this.el.addEventListener('click', (e) => {
      const btn = (e.target as Element).closest('button');
      if (btn?.dataset.grade) this.gradeSelf(btn.dataset.grade);
      else if (btn?.dataset.do === 'check') this.check();
      else if (btn?.dataset.do === 'solution') this.showSolution(!this.el.classList.contains('is-solved'));
      else if (btn?.dataset.do === 'ask') ctx.onAsk?.(ex);
      else if (btn?.dataset.do === 'reset') {
        this.reset();
        ctx.onReset(ex);
      }
    });
    this.build();
  }

  get result(): Result {
    return resultOf(this.ex, this.checked);
  }

  /** The answers as they are now, without empty ones. */
  private answers(): Answers {
    return Object.fromEntries(this.controls.map((c) => [c.key, c.read()]).filter(([, value]) => value !== ''));
  }

  /** Empty fields. */
  private build(): void {
    const { ex, ctx } = this;
    this.body.replaceChildren();
    if (ex.lead) this.body.append(rich('div', { class: 'ex-lead' }, ex.lead));
    if (ex.hint) this.body.append(rich('div', { class: 'ex-hint' }, ex.hint));
    const seed = ctx.seed === null ? null : `${ctx.seed}/${this.round}`;
    this.controls = buildFields(ex, this.body, { ...ctx, seed });
    this.showSolution(false);
    this.paint();
  }

  /** Takes over what was saved, unless it already shows just that. */
  load(saved: SavedExercise = { answers: {}, checked: {} }): void {
    if (!same(this.answers(), saved.answers)) for (const c of this.controls) c.write(saved.answers[c.key] ?? '');
    this.checked = saved.checked;
    this.paint();
  }

  reset(): void {
    this.checked = {};
    this.round++;
    this.build();
  }

  setExam(on: boolean): void {
    this.ctx.examMode = on;
    this.paint();
  }

  private changed(): void {
    this.paint();
    this.ctx.onAnswers(this.ex, this.answers());
  }

  private check(): void {
    const answers = this.answers();
    const results = grade(this.ex, answers);
    this.checked = Object.fromEntries(results.map((r) => [r.key, { got: r.got, answer: answers[r.key] ?? '' }]));
    this.paint();
    for (const { el } of this.controls) {
      el.classList.remove('is-shaking');
      if (el.dataset.mark !== 'wrong') continue;
      // So it starts again when it was wrong before too.
      void el.offsetWidth;
      el.classList.add('is-shaking');
    }
    this.ctx.onCheck(this.ex, results, answers);
  }

  private gradeSelf(points: string): void {
    this.controls.find((c) => c.key === 'self')?.write(points);
    this.check();
  }

  private showSolution(on: boolean): void {
    const { words } = this.ctx;
    this.el.classList.toggle('is-solved', on);
    this.solutionBtn.setAttribute('aria-expanded', String(on));
    this.solutionBtn.textContent = this.ex.kind === 'open' ? words.model : on ? words.hideSolution : words.showSolution;
  }

  /** The marks, the result, and whether the solution may be looked at. */
  private paint(): void {
    const { ex, ctx } = this;
    for (const c of this.controls) {
      const was = this.checked[c.key];
      if (was && was.answer === c.read() && ex.kind !== 'open') {
        c.el.dataset.mark = was.got > 0 ? 'right' : 'wrong';
      } else {
        delete c.el.dataset.mark;
        c.el.classList.remove('is-shaking');
      }
      if (c.el.matches('input, select')) c.el.setAttribute('aria-invalid', String(c.el.dataset.mark === 'wrong'));
    }
    const result = this.result;
    const tone = toneOf(result);
    this.el.dataset.tone = tone;
    const text = tone === 'none' ? '' : ctx.words.correctOf(result.got, result.max);
    // Written only when it changes: it is read out.
    if (this.resultEl.textContent !== text) this.resultEl.textContent = text;
    // An open question has no Check: its model answer is how it is checked.
    const locked = ctx.examMode && ex.kind !== 'open' && !result.done;
    this.solutionBtn.hidden = locked;
    if (locked && this.el.classList.contains('is-solved')) this.showSolution(false);
  }
}
