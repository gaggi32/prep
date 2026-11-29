// What the pack check says about the files as they are now, Claude's notes for
// the student, and every run of the pack.

import { useEffect, useState, type ReactNode } from 'react';

import { Presence } from '@/components/motion/Presence';
import { formatElapsed, formatWhen } from '@/lib/app/format';
import { showRunLog, type RunKind } from '@/lib/app/native';
import type { CheckedPack } from '@/lib/pack/validate';
import { asApiError } from '@/lib/store/errors';
import { packRuns, type PastRun, type RunStatus } from '@/lib/store/runs';

const KINDS: Record<RunKind, string> = {
  generate: 'make',
  repair: 'fix',
  revise: 'change',
  continue: 'continue',
};

const OUTCOMES: Record<RunStatus, string> = {
  queued: 'in the queue',
  running: 'going on',
  waiting: 'waiting',
  checking: 'being checked',
  done: 'done',
  failed: 'did not work',
  cancelled: 'stopped',
  interrupted: 'stopped (Prep was closed)',
  undone: 'undone',
};

/** 1230409 → "1.2M", 80248 → "80k" */
const tokens = (n: number) => (n >= 999_500 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

function Run({ run, onLog }: { run: PastRun; onLog: () => void }) {
  return (
    <li className="ck-run">
      <div className="ck-run__line">
        <span className="ck-run__kind">
          {KINDS[run.kind]}
          {run.round > 0 && ` (automatic, round ${run.round})`}
        </span>
        <span className={run.status === 'failed' ? 'rt-rust' : undefined}>{OUTCOMES[run.status]}</span>
        {run.hasLog === 1 && (
          <button type="button" className="rt-linkbtn" onClick={onLog}>
            log
          </button>
        )}
      </div>
      <div className="ck-run__facts">
        {run.at && <span>{formatWhen(run.at)}</span>}
        {run.model && <span>{run.model}</span>}
        {run.durationMs !== null && <span>{formatElapsed(run.durationMs / 1000)}</span>}
        {run.turns !== null && <span>{run.turns === 1 ? '1 turn' : `${run.turns} turns`}</span>}
        {run.inputTokens !== null && run.outputTokens !== null && (
          <span>
            {tokens(run.inputTokens)} tokens read, {tokens(run.outputTokens)} written
          </span>
        )}
      </div>
      {run.error && <p className="ck-run__error">{run.error}</p>}
    </li>
  );
}

function List({ title, items, lang }: { title: string; items: ReactNode[]; lang?: string }) {
  if (items.length === 0) return null;
  return (
    <section className="rt-section">
      <div className="rt-label">{title}</div>
      <ul className="pp-panel ck-list" lang={lang}>
        {items.map((item, i) => (
          <li key={i}>{item}</li>
        ))}
      </ul>
    </section>
  );
}

type Props = {
  packId: string;
  /** null for a pack that was never made, or that can't be read. */
  checked: CheckedPack | null;
  language: string;
  /** Present when Claude can be asked to fix the errors now. */
  onFix: (() => void) | null;
  fixing: boolean;
  /** Goes up when runs may have changed. */
  version: number;
};

export function Check({ packId, checked, language, onFix, fixing, version }: Props) {
  const [runs, setRuns] = useState<PastRun[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    packRuns(packId)
      .then((found) => current && setRuns(found))
      .catch((err) => current && setError(asApiError(err, 'Could not read the runs.').message));
    return () => {
      current = false;
    };
  }, [packId, version]);

  const showLog = (id: string) => {
    setError(null);
    showRunLog(id).catch((err) => setError(asApiError(err, 'Could not show the log.').message));
  };

  // Claude's own warnings are among the check's.
  const { errors = [], warnings = [], result } = checked ?? {};
  const lang = language === 'auto' ? undefined : language;

  return (
    <>
      <Presence when={error} motion="fold">
        {(text) => (
          <div className="rt-note rt-note--err" role="alert">
            {text}
          </div>
        )}
      </Presence>
      {checked && errors.length === 0 && (
        <div className="rt-note rt-note--ok ck-top">
          No problems: the files are complete, the answers fit their exercises, the numbers are recalculated, and the
          language is right.
        </div>
      )}
      <List title={errors.length === 1 ? '1 problem' : `${errors.length} problems`} items={errors} />
      {errors.length > 0 && onFix && (
        <button type="button" className="rt-btn rt-btn--sm rt-btn--primary" disabled={fixing} onClick={onFix}>
          {fixing ? 'starting…' : 'try to fix'}
        </button>
      )}
      <List title="warnings" items={warnings} />
      {result && (
        <>
          <List title="summary" items={[result.summary]} lang={lang} />
          <List title="added from general knowledge" items={result.supplemented} lang={lang} />
          <List title="ask your teacher" items={result.teacherQuestions} lang={lang} />
        </>
      )}
      <section className="rt-section">
        <div className="rt-label">runs</div>
        {runs.length === 0 ? (
          <div className="rt-empty">Claude hasn&apos;t worked on this pack here.</div>
        ) : (
          <ul className="pp-panel ck-runs">
            {runs.map((run) => (
              <Run key={run.id} run={run} onLog={() => showLog(run.id)} />
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
