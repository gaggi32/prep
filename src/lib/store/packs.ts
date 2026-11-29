// The packs, as the database lists them. Rust keeps the rows in step with the
// packs folder; the UI only reads them.

import { localDate } from '@/lib/app/format';

import { db } from './db';

export type PackRow = {
  id: string;
  title: string;
  subject: string;
  language: string;
  termsLanguage: string | null;
  examDate: string | null;
  /**
   * "new" (not made yet), "ready", "review" (made, with errors left), or
   * "missing" (its folder isn't there): packs.rs. What a run is doing is in
   * runs.ts.
   */
  status: string;
  /** The folder of the library it is in (folders.ts), or null. */
  folderId: number | null;
  /** 1 when Claude has worked on it, so a run can go on from there. */
  hasSession: number;
  /** When it was last changed or practised; only for comparing. */
  usedAt: string;
};

const COLUMNS = 'id, title, subject, language, terms_language AS termsLanguage, exam_date AS examDate, status, ' +
  'session_id IS NOT NULL AS hasSession, ' +
  '(SELECT folder_id FROM filed WHERE pack_id = packs.id) AS folderId, ' +
  'COALESCE(MAX(updated_at, (SELECT MAX(at) FROM attempts WHERE pack_id = packs.id)), updated_at) AS usedAt';

/**
 * Every pack: the next exam first; then the packs without one, or whose exam
 * was before `today`, newest first.
 */
export function listPacks(today = localDate()): Promise<PackRow[]> {
  return db().select<PackRow>(
    `SELECT ${COLUMNS}
       FROM packs
      ORDER BY exam_date IS NULL OR exam_date < ?,
               CASE WHEN exam_date >= ? THEN exam_date END,
               updated_at DESC, id`,
    [today, today],
  );
}

/** One pack, or null when there is none with this id. */
export async function getPack(id: string): Promise<PackRow | null> {
  const rows = await db().select<PackRow>(`SELECT ${COLUMNS} FROM packs WHERE id = ?`, [id]);
  return rows[0] ?? null;
}

/** The subjects used so far, each once. */
export async function listSubjects(): Promise<string[]> {
  const rows = await db().select<{ subject: string }>(
    `SELECT DISTINCT subject FROM packs WHERE subject <> '' ORDER BY subject COLLATE NOCASE`,
  );
  return rows.map((r) => r.subject);
}

/**
 * The pack the overlay practises: the one picked, or — when none is picked
 * yet or it is gone — the first of `packs`.
 */
export function overlayPackFrom<P extends { id: string }>(picked: string | null, packs: P[]): P | null {
  return packs.find((p) => p.id === picked) ?? packs[0] ?? null;
}
