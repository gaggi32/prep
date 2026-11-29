import { beforeEach, describe, expect, it } from 'vitest';

import { useDb } from './db';
import { isActive, latestRun, latestRuns, packState, queuedRuns, recentRuns, runsToCheck, type RunRow } from './runs';
import { testDb } from './testDb';

let raw: ReturnType<typeof testDb>['raw'];

beforeEach(() => {
  const t = testDb();
  raw = t.raw;
  useDb(t);
  for (const id of ['p', 'q']) {
    raw
      .prepare(
        `INSERT INTO packs (id, slug, dir_name, title, language, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'de-CH', 'new', 'n', 'n')`,
      )
      .run(id, id, id, id.toUpperCase());
  }
});

function add(id: string, pack: string, status: string, queuedAt = '1', round = 0) {
  raw
    .prepare(
      `INSERT INTO runs (id, pack_id, kind, status, queued_at, finished_at, round)
       VALUES (?, ?, 'generate', ?, ?, ?, ?)`,
    )
    .run(id, pack, status, queuedAt, queuedAt, round);
}

const ids = (rows: RunRow[]) => rows.map((r) => r.id);

describe('the runs of packs', () => {
  it('finds the latest of each pack', async () => {
    add('1', 'p', 'failed');
    add('2', 'q', 'done');
    add('3', 'p', 'queued');
    expect(await latestRun('p')).toMatchObject({ id: '3', packId: 'p', title: 'P', packStatus: 'new', status: 'queued' });
    expect(await latestRun('none')).toBeNull();
    expect([...(await latestRuns()).values()].map((r) => r.id).sort()).toEqual(['2', '3']);
  });

  it('lists the queue in the order it runs', async () => {
    add('new', 'p', 'queued', '3');
    add('old', 'p', 'queued', '1');
    add('repair', 'p', 'queued', '4', 1);
    add('now', 'q', 'running', '2');
    add('over', 'q', 'done', '0');
    expect(ids(await queuedRuns())).toEqual(['now', 'repair', 'old', 'new']);
  });

  it('lists what is over, one for each pack that is not being worked on', async () => {
    add('1', 'p', 'failed', '1');
    add('2', 'p', 'done', '2');
    add('3', 'q', 'cancelled', '3');
    expect(ids(await recentRuns())).toEqual(['3', '2']);
    expect(ids(await recentRuns(1))).toEqual(['3']);
    add('4', 'q', 'checking', '4');
    expect(ids(await recentRuns())).toEqual(['2']);
    expect(ids(await runsToCheck())).toEqual(['4']);
  });
});

describe('how a pack is doing', () => {
  const run = (status: RunRow['status'], more: Partial<RunRow> = {}): RunRow => ({
    id: 'r', packId: 'p', title: 'P', packStatus: 'new', kind: 'generate', status, waitUntil: null, error: null, queuedAt: null, ...more,
  });

  it('is what its run says while that is news', () => {
    expect(packState('new', null)).toEqual({ kind: 'new', text: 'not made yet' });
    expect(packState('new', run('queued')).kind).toBe('making');
    expect(packState('new', run('running', { kind: 'repair' })).text).toBe('fixing problems');
    expect(packState('ready', run('failed')).kind).toBe('failed');
    expect(packState('new', run('interrupted')).kind).toBe('stopped');
    expect(packState('ready', run('done')).kind).toBe('ready');
    expect(packState('review', run('done')).kind).toBe('review');
    expect(packState('ready', run('running', { kind: 'revise' })).text).toBe('being changed');
    expect(packState('ready', run('undone')).kind).toBe('ready');
    // A run can't go on without the folder.
    expect(packState('missing', run('running')).kind).toBe('missing');
  });

  it('says until when it waits', () => {
    const at = new Date();
    at.setHours(17, 0, 0, 0);
    expect(packState('new', run('waiting', { waitUntil: at.getTime() / 1000 })).text).toBe('waiting until 17:00');
  });

  it('knows which runs are over', () => {
    expect(isActive(null)).toBe(false);
    expect(isActive(run('done'))).toBe(false);
    expect(isActive(run('waiting'))).toBe(true);
  });
});
