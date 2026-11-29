// The band under a pack's header while a run is going (docs/DESIGN.md), and
// its parts, which the overlay's Runs tab uses too.

import { useEffect, useState } from 'react';

import { Presence } from '@/components/motion/Presence';
import { formatElapsed, formatTime } from '@/lib/app/format';
import { cancelRun, type CurrentRun, type RunTask } from '@/lib/app/native';
import { asApiError } from '@/lib/store/errors';
import type { RunRow } from '@/lib/store/runs';

const TITLES: Record<RunRow['kind'], string> = {
  generate: 'Making the pack',
  continue: 'Making the pack',
  repair: 'Fixing problems',
  revise: 'Changing the pack',
};

/** What a run that is not over is doing, and the line under it. */
export function runWords(run: RunRow, live: CurrentRun | null): { title: string; step: string } {
  switch (run.status) {
    case 'queued':
      return { title: 'In the queue', step: 'Starts when the run before it is done.' };
    case 'waiting':
      return {
        title: 'Waiting for your Claude limit',
        step: run.waitUntil
          ? `Your Claude limit resets at ${formatTime(run.waitUntil)}. Prep will continue then.`
          : 'Prep will continue when it resets.',
      };
    case 'checking':
      return { title: 'Checking the pack', step: '' };
    default:
      // Without progress it is just ending: Rust sends some from the start.
      return { title: TITLES[run.kind], step: live?.step ?? '' };
  }
}

/** How long a run has been going, counting. */
export function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span className="run-time">{formatElapsed((now - since) / 1000)}</span>;
}

const DONE: Record<RunTask['status'], string> = { pending: 'to do', in_progress: 'being done', completed: 'done' };

/** Claude's own list of what it has to do. */
export function Checklist({ tasks }: { tasks: RunTask[] }) {
  return (
    <ul className="run-tasks">
      {tasks.map((t) => (
        <li key={t.id} className="run-task" data-status={t.status}>
          <svg className="run-task__mark" width="16" height="16" viewBox="0 0 16 16" role="img" aria-label={DONE[t.status]}>
            <circle cx="8" cy="8" r="6.25" />
            {t.status === 'in_progress' && <path className="run-task__half" d="M8 1.75a6.25 6.25 0 0 1 0 12.5z" />}
            {t.status === 'completed' && <path className="run-task__tick" pathLength={1} d="m5 8.2 2.1 2.1L11 6" />}
          </svg>
          <span>{t.subject}</span>
        </li>
      ))}
    </ul>
  );
}

type EndRunProps = {
  run: RunRow;
  onError: (message: string) => void;
  /** Asks, then cancels the whole pack. */
  onCancel: () => void;
  /** That is happening. */
  cancelling?: boolean;
};

/**
 * The two ways to end a run. While its pack was never made, Cancel throws all
 * of it away, and "stop for now" keeps it to go on later. A pack that has been
 * made is never thrown away from here: its run only stops.
 */
export function EndRun({ run, onError, onCancel, cancelling = false }: EndRunProps) {
  const [stopping, setStopping] = useState(false);
  const unmade = run.packStatus === 'new';
  const stop = () => {
    setStopping(true);
    cancelRun(run.id).catch((err) => {
      setStopping(false);
      onError(asApiError(err, 'Could not stop.').message);
    });
  };
  if (!unmade) {
    return (
      <button type="button" className="rt-btn rt-btn--sm" disabled={stopping} onClick={stop}>
        {stopping ? 'stopping…' : 'stop'}
      </button>
    );
  }
  return (
    <>
      <button type="button" className="rt-btn rt-btn--sm" disabled={cancelling || stopping} onClick={onCancel}>
        {cancelling ? 'cancelling…' : 'cancel'}
      </button>
      <button
        type="button"
        className="rt-linkbtn"
        title="Keeps the pack, so you can continue it later"
        disabled={cancelling || stopping}
        onClick={stop}
      >
        {stopping ? 'stopping…' : 'stop for now'}
      </button>
    </>
  );
}

export function RunBand({ run, live, ...end }: EndRunProps & { live: CurrentRun | null }) {
  const [logOpen, setLogOpen] = useState(false);
  const { title, step } = runWords(run, live);
  return (
    <section className="pp-panel run-band" aria-label="What Claude is doing">
      <div className="run-band__cols">
        <div className="run-band__now">
          <p className="run-band__title">
            <span className={`run-dot${live ? ' is-live' : ''}`} aria-hidden="true" />
            {title}
            {live && <Elapsed since={live.startedAt} />}
          </p>
          {step && (
            <p className="run-band__step" role="status">
              {step}
            </p>
          )}
          {live?.said && <p className="run-band__said">Claude: {live.said}</p>}
        </div>
        {live && live.tasks.length > 0 && <Checklist tasks={live.tasks} />}
      </div>
      <div className="rt-btnrow">
        {/* By its id: the next run starts with a fresh button. */}
        <EndRun key={run.id} run={run} {...end} />
        {live && (
          <button type="button" className="rt-linkbtn" aria-expanded={logOpen} onClick={() => setLogOpen((open) => !open)}>
            {logOpen ? 'hide log' : 'log'}
          </button>
        )}
      </div>
      <Presence when={logOpen && live} motion="fold">
        {(shown) => (
        <ol className="run-log">
          {shown.log.map((l, i) => (
            <li key={i} className={l.problem ? 'rt-rust' : undefined}>
              <span className="run-log__at">{formatElapsed(l.at)}</span>
              {l.text}
            </li>
          ))}
        </ol>
        )}
      </Presence>
    </section>
  );
}
