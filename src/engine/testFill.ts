// For tests: fills in a card as a student would.

import { expect } from 'vitest';

import { grade, maxPoints, type Answers } from '@/lib/pack/grade';
import type { Exercise } from '@/lib/pack/schema';

export const input = (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

/** Through its fields in their order on the page. Open questions have none. */
export function fillCard(card: HTMLElement, ex: Exercise, answers: Answers) {
  if (ex.kind === 'mc' || ex.kind === 'tf') {
    const groups = [...card.querySelectorAll<HTMLElement>('[role="radiogroup"]')];
    expect(groups).toHaveLength(maxPoints(ex));
    groups.forEach((group, i) => {
      const value = answers[`${ex.kind[0] === 'm' ? 'q' : 't'}${i}`];
      const radio = group.querySelector<HTMLInputElement>(`input[value="${value}"]`)!;
      radio.checked = true;
      radio.dispatchEvent(new Event('input', { bubbles: true }));
    });
  } else if (ex.kind !== 'open') {
    const fields = [...card.querySelectorAll<HTMLInputElement>('.ex-input')];
    expect(fields).toHaveLength(maxPoints(ex));
    const keys = grade(ex, {}).map((r) => r.key);
    fields.forEach((f, i) => input(f, answers[keys[i]]));
  }
}
