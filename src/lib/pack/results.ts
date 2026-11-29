// How well exercises went: what the exercise view, the coverage tab and the
// overlay show. Pure, and part of the exported HTML.

import { maxPoints, slots, type Answers } from './grade';
import type { Exercise, ExercisesFile } from './schema';

/** What was checked, per slot: the answer that was given and the points it got. */
export type Checked = Record<string, { got: number; answer: string }>;

/** An exercise as the student left it. `answers` may be newer than what was checked. */
export type SavedExercise = { answers: Answers; checked: Checked };

export type Result = {
  got: number;
  /** Of the slots that were checked. */
  max: number;
  /** Every slot was checked; the overlay checks them one at a time. */
  done: boolean;
};

/** The points of a whole file: those got, and all there are. */
export function fileScore(file: ExercisesFile, saved: ReadonlyMap<string, SavedExercise>): { got: number; all: number } {
  const score = { got: 0, all: 0 };
  for (const ex of file.sections.flatMap((s) => s.exercises)) {
    score.got += resultOf(ex, saved.get(ex.id)?.checked).got;
    score.all += maxPoints(ex);
  }
  return score;
}

/** Slots the exercise doesn't have (it was changed since) don't count. */
export function resultOf(ex: Exercise, checked: Checked = {}): Result {
  const all = slots(ex);
  const seen = all.filter((s) => checked[s.key]);
  return {
    got: seen.reduce((n, s) => n + Math.min(checked[s.key].got, s.points), 0),
    max: seen.reduce((n, s) => n + s.points, 0),
    done: all.length > 0 && seen.length === all.length,
  };
}

export type Tone = 'none' | 'right' | 'partly' | 'wrong';

/** Teal for everything, gold from half, rust below; none when nothing was checked. */
export function toneOf({ got, max }: Pick<Result, 'got' | 'max'>): Tone {
  if (max === 0) return 'none';
  if (got >= max) return 'right';
  return got * 2 >= max ? 'partly' : 'wrong';
}
