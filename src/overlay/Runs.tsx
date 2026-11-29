// The overlay's Runs tab: the run going on with its checklist, what is queued
// after it, and the packs finished last.

import { useEffect, useState } from 'react';

import { Checklist, Elapsed, EndRun, runWords } from '@/components/RunBand';
import { useCurrentRun, useDataVersion } from '@/lib/app/events';
import { openMain } from '@/lib/app/native';
import { listPacks } from '@/lib/store/packs';
import { packState, queuedRuns, recentRuns, type PackState, type RunRow } from '@/lib/store/runs';

const COLOURS: Partial<Record<PackState['kind'], string>> = {
  ready: 'rt-teal',
  failed: 'rt-rust',
  missing: 'rt-rust',
  review: 'rt-gold',
};

type Lists = { active: RunRow[]; recent: { run: RunRow; state: PackState }[] };

export function Runs() {
  const version = useDataVersion();
  const live = useCurrentRun();
  const [lists, setLists] = useState<Lists | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    Promise.all([queuedRuns(), recentRuns(), listPacks()])
      .then(([active, recent, packs]) => {
        if (!current) return;
        const statuses = new Map(packs.map((p) => [p.id, p.status]));
        setError(null);
        setLists({ active, recent: recent.map((run) => ({ run, state: packState(statuses.get(run.packId) ?? '', run) })) });
      })
      .catch(() => current && setError('Could not read the runs.'));
    return () => {
      current = false;
    };
  }, [version]);

  const open = (run: RunRow) => void openMain(`/packs/${run.packId}`).catch(() => {});

  if (lists && lists.active.length === 0 && lists.recent.length === 0) {
    return (
      <div className="ov__body ov__center" role="tabpanel" aria-label="Runs">
        <p className="ov__big">No packs being made</p>
        <p className="ov__text">While Claude makes a pack, you can follow it here.</p>
      </div>
    );
  }
  return (
    <div className="ov__body ov-runs" role="tabpanel" aria-label="Runs">
      {error && <p className="rt-small rt-rust">{error}</p>}
      {lists?.active.map((run) => {
        const now = live?.runId === run.id ? live : null;
        const { title, step } = runWords(run, now);
        return (
          <section key={run.id} className="ov-run">
            <div className="ov-run__head">
              <button type="button" className="ov-run__name" title="Open this pack" onClick={() => open(run)}>
                {run.title}
              </button>
            </div>
            <p className="rt-small">
              {title}
              {now && <Elapsed since={now.startedAt} />}
            </p>
            {step && run.status !== 'queued' && <p className="rt-small rt-ink-faint">{step}</p>}
            {now && now.tasks.length > 0 && <Checklist tasks={now.tasks} />}
            <div className="rt-btnrow">
              {/* Only the main window may throw a pack away: its screen asks. */}
              <EndRun
                run={run}
                onError={setError}
                onCancel={() => void openMain(`/packs/${run.packId}?cancel=1`).catch(() => {})}
              />
            </div>
          </section>
        );
      })}
      {lists && lists.recent.length > 0 && (
        <ul className="ov-recent">
          {lists.recent.map(({ run, state }) => (
            <li key={run.id}>
              <button type="button" className="ov__popitem" onClick={() => open(run)}>
                <span className="ov__popitem-main">{run.title}</span>
                <span className={`ov__popitem-side ${COLOURS[state.kind] ?? ''}`}>{state.text}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
