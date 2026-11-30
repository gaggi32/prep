// The exercises of a pack: a bar with the score and the sections, and a card
// per exercise. Plain TypeScript and DOM, so the app and the exported HTML run
// the same code. Grading is lib/pack/grade.ts, the look is styles/exercises.css.

import { maxPoints, type Answers, type SlotResult } from '@/lib/pack/grade';
import { uiWords } from '@/lib/pack/language';
import type { SavedExercise } from '@/lib/pack/results';
import type { Exercise, ExercisesFile } from '@/lib/pack/schema';

import { Card, type CardContext } from './card';
import { h } from './dom';

export const FILTERS = ['all', 'unchecked', 'mistakes'] as const;
export type Filter = (typeof FILTERS)[number];

export type EngineOptions = {
  /** The pack's: for the words and the numbers. */
  language: string;
  /** Multiple-choice options are shuffled by it; null keeps them in order. */
  seed: string | null;
  examMode: boolean;
  saved: ReadonlyMap<string, SavedExercise>;
  /** How much may move right now. */
  motion: () => 'full' | 'calm' | 'off';
  onAnswers?: (ex: Exercise, answers: Answers) => void;
  onCheck?: (ex: Exercise, results: SlotResult[], answers: Answers) => void;
  onReset?: (exerciseIds: string[]) => void;
  /** Gives every exercise a button for it. */
  onAsk?: (ex: Exercise) => void;
  /** A check made every answer of a section right. */
  onPerfectSection?: (sectionId: string) => void;
  /**
   * Lay out only what can be seen at first, and the rest in small steps right
   * after: all at once took most of the time until the exercises were there.
   */
  inSteps?: boolean;
};

type Section = { id: string; el: HTMLElement; chip: HTMLButtonElement; cards: Card[] };

const isPerfect = (s: Section) =>
  s.cards.every(({ result }) => result.done && result.got === result.max);

const COUNT_MS = 500;

/** How many cards are laid out in a step. */
const STEP = 4;

export class Engine {
  private readonly sections: Section[] = [];
  private readonly cards = new Map<string, Card>();
  private readonly words;
  private readonly score = h('span', { class: 'ex-score' });
  private readonly fill = h('span', { class: 'ex-meter__fill' });
  /** All points there are. */
  private readonly points: number;
  /** The points the score shows, while it counts to the real ones. */
  private shown = 0;
  private frame = 0;
  /** Not laid out yet, unless they can be seen. */
  private later: HTMLElement[] = [];
  private timer = 0;

  constructor(
    private readonly root: HTMLElement,
    file: ExercisesFile,
    private readonly options: EngineOptions,
  ) {
    const { language, seed, examMode, saved } = options;
    this.words = uiWords(language);
    const ctx: CardContext = {
      words: this.words,
      language,
      seed,
      examMode,
      onAnswers: (ex, answers) => options.onAnswers?.(ex, answers),
      onCheck: (ex, results, answers) => {
        this.showScore(true);
        options.onCheck?.(ex, results, answers);
        const section = this.sections.find((s) => s.cards.some((c) => c.ex === ex));
        if (section && isPerfect(section)) options.onPerfectSection?.(section.id);
      },
      onReset: (ex) => {
        this.showScore(true);
        options.onReset?.([ex.id]);
      },
      onAsk: options.onAsk,
    };

    for (const { id, title, exercises } of file.sections) {
      const name = `${id} · ${title}`;
      const el = h('section', { class: 'ex-section' }, h('h2', {}, name));
      const chip = h('button', { type: 'button', class: 'ex-chip', title: name }, name);
      chip.addEventListener('click', () => this.scrollTo(el));
      const section: Section = { id, el, chip, cards: [] };
      for (const ex of exercises) {
        // An id that is there twice (the pack check says so) has one result.
        if (this.cards.has(ex.id)) continue;
        const card = new Card(ex, ctx);
        card.load(saved.get(ex.id));
        this.cards.set(ex.id, card);
        section.cards.push(card);
        el.append(card.el);
      }
      this.sections.push(section);
    }
    this.points = [...this.cards.values()].reduce((n, c) => n + maxPoints(c.ex), 0);

    if (options.inSteps) {
      this.later = [...this.cards.values()].map((c) => c.el);
      for (const el of this.later) el.classList.add('is-later');
      const step = () => {
        for (const el of this.later.splice(0, STEP)) el.classList.remove('is-later');
        // A timer: a hidden window gets no animation frames.
        if (this.later.length > 0) this.timer = window.setTimeout(step, 16);
      };
      // After the first picture, and the tab's own entrance has begun.
      this.timer = window.setTimeout(step, 60);
    }
    root.replaceChildren(
      h(
        'div',
        { class: 'ex-bar' },
        h('div', { class: 'ex-bar__score' }, this.score, h('span', { class: 'ex-meter' }, this.fill)),
        h('div', { class: 'ex-chips' }, ...this.sections.map((s) => s.chip)),
      ),
      ...this.sections.map((s) => s.el),
    );
    this.showScore(false);
  }

  /**
   * Shows only some of the exercises; returns how many. They are picked now
   * and stay, so one doesn't vanish the moment it is right.
   */
  setFilter(filter: Filter): number {
    // Not before the first time: it is called right after building.
    if (filter !== 'all') this.layOutAll();
    let count = 0;
    for (const section of this.sections) {
      let any = false;
      for (const { el, result } of section.cards) {
        el.hidden =
          (filter === 'unchecked' && result.done) || (filter === 'mistakes' && result.got === result.max);
        if (!el.hidden) {
          any = true;
          count++;
        }
      }
      section.el.hidden = !any;
      section.chip.disabled = !any;
    }
    return count;
  }

  setExam(on: boolean): void {
    for (const card of this.cards.values()) card.setExam(on);
  }

  /**
   * What was saved meanwhile somewhere else. The card in use stays as it is.
   * A window behind another one keeps its focused element, but nobody types
   * there: the overlay may just have checked that very exercise.
   */
  load(saved: ReadonlyMap<string, SavedExercise>): void {
    const inUse = document.hasFocus() ? document.activeElement : null;
    for (const [id, card] of this.cards) {
      if (!card.el.contains(inUse)) card.load(saved.get(id));
    }
    this.showScore(true);
  }

  /** Goes to an exercise; false when there is none with this id, or it is filtered out. */
  reveal(id: string): boolean {
    const card = this.cards.get(id);
    if (!card || card.el.hidden) return false;
    this.scrollTo(card.el);
    card.el.focus({ preventScroll: true });
    return true;
  }

  resetAll(): void {
    for (const card of this.cards.values()) card.reset();
    this.showScore(true);
    this.options.onReset?.([...this.cards.keys()]);
  }

  destroy(): void {
    clearTimeout(this.timer);
    cancelAnimationFrame(this.frame);
    this.root.replaceChildren();
  }

  /** Now, so that every place on the page is where it stays. */
  private layOutAll(): void {
    clearTimeout(this.timer);
    for (const el of this.later.splice(0)) el.classList.remove('is-later');
  }

  private scrollTo(el: HTMLElement): void {
    this.layOutAll();
    el.scrollIntoView({ block: 'start', behavior: this.options.motion() === 'full' ? 'smooth' : 'auto' });
  }

  private showScore(count: boolean): void {
    let got = 0;
    let max = 0;
    let done = 0;
    for (const { result } of this.cards.values()) {
      got += result.got;
      max += result.max;
      if (result.done) done++;
    }
    this.fill.style.width = `${this.points ? (got / this.points) * 100 : 0}%`;
    const show = (n: number) => {
      this.shown = n;
      this.score.textContent = this.words.score(n, max, done, this.cards.size);
    };

    cancelAnimationFrame(this.frame);
    const from = this.shown;
    if (!count || from === got || this.options.motion() === 'off') return show(got);
    const start = performance.now();
    const step = (now: number) => {
      const k = Math.min(1, Math.max(0, (now - start) / COUNT_MS));
      show(Math.round(from + (got - from) * (1 - (1 - k) ** 3)));
      if (k < 1) this.frame = requestAnimationFrame(step);
    };
    step(start);
    this.frame = requestAnimationFrame(step);
  }
}
