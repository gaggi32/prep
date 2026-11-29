// One item (items.ts) on the overlay's screen: answer it, check it, see the
// solution, go on. Enter does the next of these, except grading an open
// question: that takes 2, 1 or 0, or a click.
//
// Looking at the solution without checking saves nothing: the item stays a
// mistake or unchecked, so it comes up again.

import { grade, total, type Answers, type SlotResult } from '@/lib/pack/grade';
import type { UiWords } from '@/lib/pack/language';
import { toneOf } from '@/lib/pack/results';

import { h, rich } from './dom';
import { buildFields, type Control } from './fields';
import type { Item } from './items';

export type ItemOptions = {
  words: UiWords;
  language: string;
  /** Multiple-choice options are shuffled by it; null keeps them in order. */
  seed: string | null;
  /** No solution before Check. */
  examMode: boolean;
  /** False while another item of the exercise is still to come: the explanation has its answer too. */
  explain: boolean;
  /** Both by the slots of the whole exercise. An empty answer is "". */
  onCheck: (results: SlotResult[], answers: Answers) => void;
  onNext: () => void;
};

/** "model": an open question shows its model answer and waits for the grade. */
type Phase = 'asking' | 'model' | 'done';

export class ItemView {
  readonly el: HTMLElement;
  private readonly controls: Control[];
  private readonly main: HTMLButtonElement;
  private readonly solutionBtn: HTMLButtonElement;
  private readonly resultEl = h('span', { class: 'ex-result', role: 'status' });
  private readonly foot: HTMLElement;
  private phase: Phase = 'asking';

  constructor(
    private readonly item: Item,
    private readonly options: ItemOptions,
  ) {
    const { part, prompt } = item;
    const { words, examMode, explain } = options;
    const open = part.kind === 'open';
    const body = h('div', { class: 'ex-body' });
    if (part.lead) body.append(rich('div', { class: 'ex-lead' }, part.lead));
    if (part.hint) body.append(rich('div', { class: 'ex-hint' }, part.hint));
    if (prompt) body.append(rich('div', { class: 'ex-q__text' }, prompt));
    this.controls = buildFields(part, body, options);

    this.main = h('button', { type: 'button', class: 'ex-btn ex-btn--main' }, open ? words.model : words.check);
    this.main.addEventListener('click', () => this.go());
    this.solutionBtn = h('button', { type: 'button', class: 'ex-btn' }, words.showSolution);
    this.solutionBtn.hidden = open || examMode;
    this.solutionBtn.addEventListener('click', () => this.finish());
    body.addEventListener('click', (e) => {
      const points = (e.target as Element).closest<HTMLElement>('[data-grade]')?.dataset.grade;
      if (points) this.gradeSelf(points);
    });
    for (const c of this.controls) if (c.key === 'self') c.el.tabIndex = -1;

    this.foot = h('footer', { class: 'ex-foot' }, this.resultEl, this.solutionBtn, this.main);
    this.el = h(
      'article',
      { class: 'ex-card', 'data-kind': part.kind },
      body,
      explain &&
        part.explain &&
        h(
          'div',
          { class: 'ex-explain' },
          h('strong', { class: 'ex-explain__title' }, words.explanation),
          rich('div', {}, part.explain),
        ),
      this.foot,
    );
  }

  /** Enter: check or go on. Without an answer it goes to the first field; only a click checks nothing. */
  enter(): void {
    const empty = this.controls.every((c) => c.read().trim() === '');
    if (this.phase === 'model' || (this.phase === 'asking' && empty)) this.focus();
    else this.go();
  }

  /**
   * To what comes next: the first field, the grades, or Next. To the grades'
   * row, not to one of them: a second Enter would give full marks unread.
   */
  focus(): void {
    let to: HTMLElement | null = this.main;
    if (this.phase === 'model') to = this.el.querySelector<HTMLElement>('.ex-self');
    else if (this.phase === 'asking') {
      const { el } = this.controls[0];
      to = el.matches('input, select, textarea') ? el : el.querySelector('input');
    }
    to?.focus({ preventScroll: true });
  }

  private go(): void {
    if (this.phase === 'done') this.options.onNext();
    else if (this.phase === 'asking' && this.item.part.kind === 'open') {
      this.phase = 'model';
      this.el.classList.add('is-solved');
      // The grades are the buttons now.
      this.foot.hidden = true;
      this.focus();
    } else if (this.phase === 'asking') this.check();
  }

  /** Grades an open question whose model answer is shown; false when there is nothing to grade. */
  gradeSelf(points: string): boolean {
    if (this.phase !== 'model') return false;
    this.controls.find((c) => c.key === 'self')?.write(points);
    this.check();
    return true;
  }

  private check(): void {
    const { part, keys } = this.item;
    const read = Object.fromEntries(this.controls.map((c) => [c.key, c.read()]));
    const results = grade(part, read);
    results.forEach((r, i) => {
      const el = this.controls.find((c) => c.key === r.key)?.el;
      if (!el || part.kind === 'open') return;
      el.dataset.mark = r.got > 0 ? 'right' : 'wrong';
      if (el.matches('input, select')) el.setAttribute('aria-invalid', String(r.got === 0));
      if (r.got === 0) el.classList.add('is-shaking');
    });

    const { got, max } = total(results);
    this.el.dataset.tone = toneOf({ got, max });
    this.resultEl.textContent = `${got === max ? '✓' : '✗'} ${this.options.words.correctOf(got, max)}`;

    const answers = Object.fromEntries(results.map((r, i) => [keys[i], read[r.key] ?? '']));
    // An open question's own words; none written here leave earlier ones alone.
    if (read.text?.trim()) answers.text = read.text;
    this.finish();
    this.options.onCheck(
      results.map((r, i) => ({ ...r, key: keys[i] })),
      answers,
    );
  }

  /** Shows the solution. The answer can't be changed any more. */
  private finish(): void {
    this.phase = 'done';
    this.el.classList.add('is-solved');
    for (const c of this.controls) {
      const fields = c.el.matches('input, select, textarea') ? [c.el] : c.el.querySelectorAll('input, button');
      for (const f of fields) (f as HTMLInputElement | HTMLButtonElement).disabled = true;
    }
    this.solutionBtn.hidden = true;
    this.foot.hidden = false;
    this.main.textContent = this.options.words.next;
    this.focus();
  }
}
