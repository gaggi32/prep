// "Am I ready?": every objective and term with the parts of the guide and the
// exercises that belong to it, coloured by how those went.

import { useEffect, useMemo, useState } from 'react';

import Link from '@/components/Link';
import { useDataVersion } from '@/lib/app/events';
import { coverageRows, type CoverageRow } from '@/lib/pack/coverage';
import type { GuideSection } from '@/lib/pack/markdown';
import type { SavedExercise, Tone } from '@/lib/pack/results';
import type { CoverageFile, ExercisesFile } from '@/lib/pack/schema';
import { loadPractice } from '@/lib/store/practice';

const TONES: Record<Tone, string> = {
  none: 'not checked yet',
  right: 'all right',
  partly: 'partly right',
  wrong: 'mostly wrong',
};

type Props = {
  packId: string;
  file: CoverageFile;
  guide: GuideSection[];
  exercises: ExercisesFile | null;
  /** What the pack was asked to have: only that can be missing. */
  wants: { guide: boolean; exercises: boolean };
  language: string;
  /** Ask Claude about an objective. */
  onAsk: (id: string, text: string) => void;
};

export function Coverage({ packId, file, guide, exercises, wants, language, onAsk }: Props) {
  const version = useDataVersion();
  const [saved, setSaved] = useState<ReadonlyMap<string, SavedExercise>>(new Map());
  useEffect(() => {
    let current = true;
    // Without it every exercise just shows as not checked.
    loadPractice(packId, exercises)
      .then((found) => current && setSaved(found))
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [packId, exercises, version]);

  /** The section each anchor is in. */
  const sectionOf = useMemo(() => new Map(guide.flatMap((s) => s.anchors.map((a) => [a, s] as const))), [guide]);
  const rows = useMemo(
    () => coverageRows(file, new Set(sectionOf.keys()), exercises, saved),
    [file, sectionOf, exercises, saved],
  );

  const gaps = rows.objectives.filter(
    (r) => (wants.guide && r.guide.length === 0) || (wants.exercises && r.exercises.length === 0),
  ).length;
  const right = rows.objectives.filter((r) => r.tone === 'right').length;
  const base = `/packs/${packId}`;
  const lang = language === 'auto' ? undefined : language;

  const missing = (what: string, gap: boolean) =>
    gap ? <span className="rt-rust">no {what}</span> : <span className="rt-ink-faint">–</span>;

  const list = (title: string, items: CoverageRow[], objectives: boolean) => (
    <section className="rt-section">
      <div className="rt-label">{title}</div>
      <ul className="pp-panel cv">
        {items.map((row, i) => (
          <li key={row.id ?? i} className="cv-row">
            <span className={`cv-dot is-${row.tone}`} role="img" aria-label={TONES[row.tone]} title={TONES[row.tone]} />
            <div className="cv-what">
              {row.id && <span className="cv-id">{row.id}</span>}
              <span lang={lang}>{row.text}</span>
              {row.id && (
                <button
                  type="button"
                  className="rt-linkbtn cv-ask"
                  aria-label={`Ask Claude about ${row.id}`}
                  onClick={() => row.id && onAsk(row.id, row.text)}
                >
                  ask Claude
                </button>
              )}
            </div>
            <div className="cv-guide" lang={lang}>
              {row.guide.map((a) => (
                <Link key={a} href={`${base}/guide?to=${encodeURIComponent(a.slice(1))}`} replace>
                  {sectionOf.get(a)?.title || a}
                </Link>
              ))}
              {row.guide.length === 0 && missing('guide section', objectives && wants.guide)}
            </div>
            <div className="cv-chips">
              {row.exercises.map((ex) => (
                <Link
                  key={ex.id}
                  href={`${base}/exercises?to=${ex.id}`}
                  replace
                  className={`cv-chip is-${ex.tone}`}
                  title={`${ex.title} (${TONES[ex.tone]})`}
                  aria-label={`${ex.id}, ${TONES[ex.tone]}`}
                >
                  {ex.id}
                </Link>
              ))}
              {row.exercises.length === 0 && missing('exercise', objectives && wants.exercises)}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );

  return (
    <>
      <p className="cv-sum">
        {right} of {rows.objectives.length} objectives all right so far.{' '}
        {gaps === 0 ? (
          'Nothing is missing.'
        ) : (
          <span className="rt-rust">{gaps === 1 ? 'One objective is' : `${gaps} objectives are`} not fully covered.</span>
        )}
      </p>
      {list('objectives', rows.objectives, true)}
      {rows.terms.length > 0 && list('terms', rows.terms, false)}
    </>
  );
}
