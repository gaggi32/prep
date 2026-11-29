// What a student fills in, for each kind of exercise. Every slot
// (lib/pack/grade.ts) has one control.

import { clozeGaps, solutionText } from '@/lib/pack/grade';
import type { UiWords } from '@/lib/pack/language';
import type { Exercise } from '@/lib/pack/schema';

import { h, rich, shuffled, uid } from './dom';

export type Control = {
  /** The slot's key, or "text" for an open question's own words, which are kept but not graded. */
  key: string;
  /** Gets `data-mark` once it was checked. */
  el: HTMLElement;
  read: () => string;
  write: (value: string) => void;
};

export type FieldContext = {
  words: UiWords;
  language: string;
  /** Multiple-choice options are shuffled by it; null keeps them in order. */
  seed: string | null;
};

type Of<K extends Exercise['kind']> = Extract<Exercise, { kind: K }>;
type Input = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

const typed = (key: string, el: Input): Control => ({
  key,
  el,
  read: () => el.value,
  // A choice the exercise no longer has leaves a list unchosen, not blank.
  write: (value) => {
    el.value = value;
    if (el instanceof HTMLSelectElement && el.selectedIndex < 0) el.value = '';
  },
});

const picked = (key: string, el: HTMLElement, radios: HTMLInputElement[]): Control => ({
  key,
  el,
  read: () => radios.find((r) => r.checked)?.value ?? '',
  write: (value) => radios.forEach((r) => (r.checked = r.value === value)),
});

const solved = (text: string) => h('span', { class: 'ex-sol' }, `✓ ${text}`);

/** A list to choose from; nothing is chosen at first. */
function list(options: string[], none: string, attrs: Record<string, string>): HTMLSelectElement {
  const el = h('select', { class: 'ex-input', ...attrs }, h('option', { value: '' }, none));
  for (const option of options) {
    const item = h('option', {}, option);
    item.value = option;
    el.append(item);
  }
  // Written out: an empty attribute would not be set (dom.ts), and its value would be its text.
  el.options[0].value = '';
  el.value = '';
  return el;
}

function mc(ex: Of<'mc'>, body: HTMLElement, { seed }: FieldContext): Control[] {
  return ex.questions.map((q, i) => {
    const key = `q${i}`;
    const id = uid();
    const order = q.options.map((_, o) => o);
    const radios: HTMLInputElement[] = [];
    const question = rich('div', { class: 'ex-q__text', id }, ex.questions.length > 1 ? `${i + 1}. ${q.q}` : q.q);
    const box = h('div', { class: 'ex-q', role: 'radiogroup', 'aria-labelledby': id }, question);
    for (const o of seed === null ? order : shuffled(order, `${seed}/${ex.id}/${key}`)) {
      const radio = h('input', { type: 'radio', name: `${id}-o`, value: String(o) });
      radios.push(radio);
      box.append(
        h('label', { class: o === q.answer ? 'ex-opt is-solution' : 'ex-opt' }, radio, h('span', {}, q.options[o])),
      );
    }
    if (q.explain) box.append(rich('div', { class: 'ex-fix' }, q.explain));
    body.append(box);
    return picked(key, box, radios);
  });
}

function tf(ex: Of<'tf'>, body: HTMLElement, { words }: FieldContext): Control[] {
  return ex.items.map((item, i) => {
    const id = uid();
    const radios: HTMLInputElement[] = [];
    const buttons = (['true', 'false'] as const).map((value) => {
      const radio = h('input', { type: 'radio', name: `${id}-o`, value });
      radios.push(radio);
      const right = value === String(item.answer);
      return h('label', { class: right ? 'ex-tf__btn is-solution' : 'ex-tf__btn' }, radio, h('span', {}, words[value]));
    });
    const row = h(
      'div',
      { class: 'ex-tf' },
      h('div', { class: 'ex-tf__pick', role: 'radiogroup', 'aria-labelledby': id }, ...buttons),
      h('div', {}, rich('div', { id }, item.statement), item.fix && rich('div', { class: 'ex-fix' }, item.fix)),
    );
    body.append(row);
    return picked(`t${i}`, row, radios);
  });
}

function table(ex: Of<'table'>, body: HTMLElement, { words, language }: FieldContext): Control[] {
  const controls: Control[] = [];
  const heads = ex.columns.map((c) => h('th', { scope: 'col', id: uid() }, c.head));
  const rows = ex.rows.map((row, r) => {
    const label = rich('th', { scope: 'row', id: uid() }, row.label);
    const cells = ex.columns.map((column, c) => {
      const key = `r${r}c${c}`;
      const select = list(column.options, words.choose, { 'aria-labelledby': `${label.id} ${heads[c].id}` });
      controls.push(typed(key, select));
      return h('td', {}, select, solved(solutionText(ex, key, language)));
    });
    return h('tr', {}, label, ...cells);
  });
  const head = h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, ex.rowHead), ...heads));
  body.append(h('div', { class: 'ex-table' }, h('table', {}, head, h('tbody', {}, ...rows))));
  return controls;
}

function form(ex: Of<'form'>, body: HTMLElement, { words, language }: FieldContext): Control[] {
  return ex.fields.map((field, i) => {
    const key = `f${i}`;
    const id = uid();
    const input =
      field.type === 'choice'
        ? list(field.options, words.choose, { id })
        : h('input', {
            id,
            type: 'text',
            autocomplete: 'off',
            spellcheck: 'false',
            class: field.type === 'number' ? 'ex-input ex-input--number' : 'ex-input ex-input--text',
            inputmode: field.type === 'number' && 'decimal',
          });
    const unit = field.type === 'number' && field.unit;
    body.append(
      h(
        'div',
        { class: 'ex-field' },
        rich('label', { for: id }, field.label),
        h(
          'div',
          { class: 'ex-field__in' },
          input,
          unit && h('span', { class: 'ex-unit' }, unit),
          solved(solutionText(ex, key, language)),
        ),
      ),
    );
    return typed(key, input);
  });
}

/** Stands for a gap while the text around it is rendered, so bold can go across gaps. */
const GAP = '';

function cloze(ex: Of<'cloze'>, body: HTMLElement, { language }: FieldContext): Control[] {
  const gaps = clozeGaps(ex.text);
  // By the alphabet: the bank often comes in the order of the gaps.
  const bank = [...new Set(ex.bank)].sort((a, b) => a.localeCompare(b, language === 'auto' ? undefined : language));
  const controls: Control[] = [];
  const text = rich('div', { class: 'ex-cloze' }, ex.text.replaceAll(GAP, '').replace(/\[\[(.+?)\]\]/g, GAP));

  const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const parts = node.data.split(GAP);
    if (parts.length === 1) continue;
    const pieces: (Node | string)[] = [parts[0]];
    for (const after of parts.slice(1)) {
      const n = controls.length;
      const select = list(bank, '…', { 'aria-label': String(n + 1) });
      controls.push(typed(`g${n}`, select));
      pieces.push(select, solved(gaps[n]), after);
    }
    node.replaceWith(...pieces);
  }
  body.append(text);
  return controls;
}

function open(ex: Of<'open'>, body: HTMLElement, { words }: FieldContext): Control[] {
  const id = uid();
  const text = h('textarea', { class: 'ex-input ex-open', 'aria-labelledby': id, placeholder: words.yourAnswer, rows: '5' });
  const model = h('div', { class: 'ex-model' }, h('strong', { class: 'ex-explain__title' }, words.model));
  model.append(rich('div', {}, ex.model));
  if (ex.rubric) {
    model.append(
      h('strong', { class: 'ex-explain__title' }, words.rubric),
      h('ul', {}, ...ex.rubric.map((line) => h('li', {}, line))),
    );
  }
  const grades = [
    ['2', words.selfRight],
    ['1', words.selfPartly],
    ['0', words.selfWrong],
  ].map(([value, label]) =>
    h('button', { type: 'button', class: 'ex-btn ex-btn--small', 'data-grade': value, 'aria-pressed': 'false' }, label),
  );
  const self = h('div', { class: 'ex-self', role: 'group', 'aria-label': words.selfGrade }, words.selfGrade, ...grades);
  body.append(rich('div', { class: 'ex-q__text', id }, ex.question), text, model, self);
  return [
    typed('text', text),
    {
      key: 'self',
      el: self,
      read: () => grades.find((b) => b.getAttribute('aria-pressed') === 'true')?.dataset.grade ?? '',
      write: (value) => grades.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.grade === value))),
    },
  ];
}

/** Puts an exercise's fields into `body`. */
export function buildFields(ex: Exercise, body: HTMLElement, ctx: FieldContext): Control[] {
  switch (ex.kind) {
    case 'mc':
      return mc(ex, body, ctx);
    case 'tf':
      return tf(ex, body, ctx);
    case 'table':
      return table(ex, body, ctx);
    case 'form':
      return form(ex, body, ctx);
    case 'cloze':
      return cloze(ex, body, ctx);
    case 'open':
      return open(ex, body, ctx);
  }
}
