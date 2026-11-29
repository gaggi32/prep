// The coverage tab's rows: which parts of the guide and which exercises belong
// to each objective and term, and how well the exercises went.

import { resultOf, toneOf, type SavedExercise, type Tone } from './results';
import type { CoverageFile, Exercise, ExercisesFile } from './schema';

export type CoverageRow = {
  /** "LZ1"; null for a term. */
  id: string | null;
  text: string;
  /** Anchors with "#". Only sections and exercises that exist are listed. */
  guide: string[];
  exercises: { id: string; title: string; tone: Tone }[];
  /** All its exercises together. */
  tone: Tone;
};

export function coverageRows(
  file: CoverageFile,
  anchors: ReadonlySet<string>,
  exercises: ExercisesFile | null,
  saved: ReadonlyMap<string, SavedExercise>,
): { objectives: CoverageRow[]; terms: CoverageRow[] } {
  const byId = new Map<string, Exercise>();
  for (const section of exercises?.sections ?? []) for (const ex of section.exercises) byId.set(ex.id, ex);

  const row = (id: string | null, text: string, guide: string[], ids: string[]): CoverageRow => {
    const sum = { got: 0, max: 0 };
    const chips = [...new Set(ids)].flatMap((x) => {
      const ex = byId.get(x);
      if (!ex) return [];
      const result = resultOf(ex, saved.get(x)?.checked);
      sum.got += result.got;
      sum.max += result.max;
      return [{ id: ex.id, title: ex.title, tone: toneOf(result) }];
    });
    return { id, text, guide: [...new Set(guide)].filter((a) => anchors.has(a)), exercises: chips, tone: toneOf(sum) };
  };
  return {
    objectives: file.objectives.map((o) => row(o.id, o.text, o.guide, o.exercises)),
    terms: file.terms.map((t) => row(null, t.term, t.guide ? [t.guide] : [], t.exercises)),
  };
}
