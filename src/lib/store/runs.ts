// The runs that make packs, as the database lists them (src-tauri/src/runs.rs
// writes them), and what a run and its pack together mean for the user.

import { formatTime } from '@/lib/app/format';
import type { RunKind } from '@/lib/app/native';

import { db } from './db';
import type { PackRow } from './packs';

/** Not over yet: ACTIVE in runs.rs. */
export const ACTIVE = ['queued', 'running', 'waiting', 'checking'] as const;

export type RunStatus = (typeof ACTIVE)[number] | 'done' | 'failed' | 'cancelled' | 'interrupted' | 'undone';

export type RunRow = {
  id: string;
  packId: string;
  /** The pack's. */
  title: string;
  /** The pack's: "new" until it has been made once (packs.ts). */
  packStatus: PackRow['status'];
  kind: RunKind;
  status: RunStatus;
  /** Unix time at which a waiting run goes on. */
  waitUntil: number | null;
  error: string | null;
  /** As Rust writes times. */
  queuedAt: string | null;
};

const SELECT = `SELECT r.id, r.pack_id AS packId, p.title, p.status AS packStatus, r.kind, r.status, r.wait_until AS waitUntil, r.error,
                       r.queued_at AS queuedAt
                  FROM runs r JOIN packs p ON p.id = r.pack_id`;

/** Each pack's latest run, by the pack's id. */
export async function latestRuns(): Promise<Map<string, RunRow>> {
  const rows = await db().select<RunRow>(
    `${SELECT} WHERE r.rowid IN (SELECT MAX(rowid) FROM runs GROUP BY pack_id)`,
  );
  return new Map(rows.map((r) => [r.packId, r]));
}

/** A pack's latest run, or null before its first. */
export async function latestRun(packId: string): Promise<RunRow | null> {
  const rows = await db().select<RunRow>(`${SELECT} WHERE r.pack_id = ? ORDER BY r.rowid DESC LIMIT 1`, [packId]);
  return rows[0] ?? null;
}

/** One run in a pack's history; what was not measured (yet) is null. */
export type PastRun = Pick<RunRow, 'id' | 'kind' | 'status' | 'error'> & {
  /** 0 when the user started it, else the round of fixing Prep started by itself. */
  round: number;
  model: string | null;
  /** As Rust writes times. */
  at: string | null;
  durationMs: number | null;
  turns: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** 1 while its log is kept. */
  hasLog: number;
};

/** All of a pack's runs, the latest first. */
export function packRuns(packId: string): Promise<PastRun[]> {
  return db().select<PastRun>(
    `SELECT id, kind, status, error, round, model, COALESCE(started_at, queued_at) AS at, duration_ms AS durationMs,
            num_turns AS turns, input_tokens AS inputTokens, output_tokens AS outputTokens, log_dir IS NOT NULL AS hasLog
       FROM runs WHERE pack_id = ? ORDER BY rowid DESC`,
    [packId],
  );
}

/** Whether a run queued `at` or later finished. */
export async function finishedSince(packId: string, at: string): Promise<boolean> {
  const rows = await db().select(
    `SELECT 1 FROM runs WHERE pack_id = ? AND queued_at >= ? AND status = 'done' LIMIT 1`,
    [packId, at],
  );
  return rows.length > 0;
}

/** The runs whose result still has to be checked, oldest first. */
export function runsToCheck(): Promise<RunRow[]> {
  return db().select<RunRow>(`${SELECT} WHERE r.status = 'checking' ORDER BY r.rowid`);
}

/** The queue in its order (as `next` in runs.rs), the run going on first. */
export function queuedRuns(): Promise<RunRow[]> {
  return db().select<RunRow>(
    `${SELECT}
      WHERE r.status IN (${ACTIVE.map((s) => `'${s}'`).join(', ')})
      ORDER BY r.status = 'queued', r.round > 0 DESC, r.queued_at, r.rowid`,
  );
}

/** The latest runs that are over, one for each pack that has none going on. */
export function recentRuns(limit = 5): Promise<RunRow[]> {
  return db().select<RunRow>(
    `${SELECT}
      WHERE r.rowid IN (SELECT MAX(rowid) FROM runs GROUP BY pack_id)
        AND r.status NOT IN (${ACTIVE.map((s) => `'${s}'`).join(', ')})
      ORDER BY r.finished_at DESC, r.rowid DESC
      LIMIT ?`,
    [limit],
  );
}

export function isActive(run: RunRow | null | undefined): run is RunRow {
  return !!run && (ACTIVE as readonly string[]).includes(run.status);
}

export type PackState = {
  kind: 'missing' | 'making' | 'waiting' | 'stopped' | 'failed' | 'review' | 'ready' | 'new';
  /** A few words, for a list. */
  text: string;
};

/**
 * How a pack is doing: its latest run while that says more than the pack
 * itself. One that was undone says nothing.
 */
export function packState(status: PackRow['status'], run: RunRow | null | undefined): PackState {
  if (status === 'missing') return { kind: 'missing', text: 'folder missing' };
  switch (run?.status) {
    case 'queued':
      return { kind: 'making', text: 'in the queue' };
    case 'running':
      return { kind: 'making', text: run.kind === 'repair' ? 'fixing problems' : run.kind === 'revise' ? 'being changed' : 'being made' };
    case 'checking':
      return { kind: 'making', text: 'being checked' };
    case 'waiting':
      return { kind: 'waiting', text: run.waitUntil ? `waiting until ${formatTime(run.waitUntil)}` : 'waiting' };
    case 'failed':
      return { kind: 'failed', text: 'did not work' };
    case 'cancelled':
    case 'interrupted':
      return { kind: 'stopped', text: 'stopped' };
  }
  if (status === 'ready') return { kind: 'ready', text: 'ready' };
  if (status === 'review') return { kind: 'review', text: 'needs a look' };
  return { kind: 'new', text: 'not made yet' };
}
