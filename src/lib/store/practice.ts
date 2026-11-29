// What a student did with a pack's exercises. `attempts` has a row for every
// slot that was checked; the latest of a slot counts. `practice` has the
// answers as they are now, checked or not, one row per exercise. Its JSON:
//
//   { "v": 1, "answers": { "q0": "2" }, "since": 41, "of": "1x0k…" }
//
// `since` is the last attempt before the exercise was reset: attempts up to it
// are history and don't count. `of` is the exercise's fingerprint. When the
// exercise has another one now, it was changed: nothing saved counts, and the
// next save starts over. (Until then, undoing the change brings all of it
// back.) Without `of` it counts. Only this file knows that shape.

import { fingerprint } from '@/lib/pack/fingerprint';
import type { Answers, SlotResult } from '@/lib/pack/grade';
import type { Checked, SavedExercise } from '@/lib/pack/results';
import type { Exercise, ExercisesFile } from '@/lib/pack/schema';

import { db, type Stmt } from './db';

// Rust may run two calls in either order, so writes go one after another and
// a read waits for them.
let writes: Promise<unknown> = Promise.resolve();

function write(statements: Stmt[]): Promise<void> {
  const done = writes.then(async () => {
    await db().batch(statements);
  });
  writes = done.catch(() => {});
  return done;
}

/** A row with these answers, unless there is one; then `update` makes its new JSON. */
const upsert = (update: string) =>
  `INSERT INTO practice (pack_id, exercise_id, state_json)
   VALUES (?1, ?2, json_object('v', 1, 'answers', json(?3), 'since', 0, 'of', ?4))
   ON CONFLICT (pack_id, exercise_id) DO UPDATE SET state_json = ${update}`;

const REPLACE = upsert(`json_set(practice.state_json, '$.answers', json(?3), '$.of', ?4)`);
const MERGE = upsert(
  `json_set(practice.state_json, '$.of', ?4,
            '$.answers', json_patch(json_extract(practice.state_json, '$.answers'), ?3))`,
);

/** The last attempt so far: up to it, all are history. */
const SO_FAR = '(SELECT COALESCE(MAX(id), 0) FROM attempts WHERE pack_id = ?1 AND exercise_id = ?2)';

/** Goes before every save: what was saved for another version starts over. */
const startOver = (packId: string, ex: Exercise): Stmt => ({
  sql: `UPDATE practice SET state_json = json_object('v', 1, 'answers', json('{}'), 'since', ${SO_FAR})
         WHERE pack_id = ?1 AND exercise_id = ?2 AND json_extract(state_json, '$.of') <> ?3`,
  params: [packId, ex.id, fingerprint(ex)],
});

/** All answers of an exercise as they are now. */
export function saveAnswers(packId: string, ex: Exercise, answers: Answers): Promise<void> {
  return write([
    startOver(packId, ex),
    { sql: REPLACE, params: [packId, ex.id, JSON.stringify(answers), fingerprint(ex)] },
  ]);
}

/** Slots that were just checked. Answers not among `answers` stay as they are. */
export function saveCheck(packId: string, ex: Exercise, results: SlotResult[], answers: Answers): Promise<void> {
  const at = new Date().toISOString();
  return write([
    startOver(packId, ex),
    ...results.map((r) => ({
      sql: 'INSERT INTO attempts (pack_id, exercise_id, slot, correct, answer, at) VALUES (?, ?, ?, ?, ?, ?)',
      params: [packId, ex.id, r.key, r.got, answers[r.key] ?? '', at],
    })),
    { sql: MERGE, params: [packId, ex.id, JSON.stringify(answers), fingerprint(ex)] },
  ]);
}

/** Start exercises over. Their attempts stay, as history. */
export function resetExercises(packId: string, exerciseIds: string[]): Promise<void> {
  return write(
    exerciseIds.map((id) => ({
      sql: `INSERT INTO practice (pack_id, exercise_id, state_json)
            VALUES (?1, ?2, json_object('v', 1, 'answers', json('{}'), 'since', ${SO_FAR}))
            ON CONFLICT (pack_id, exercise_id) DO UPDATE SET state_json = excluded.state_json`,
      params: [packId, id],
    })),
  );
}

/**
 * A practice row; one that can't be read counts as empty. The overlay empties
 * an answer by saving "", which is the same as none.
 */
function readState(json: string): { answers: Answers; since: number; of: string | null } {
  try {
    const s = JSON.parse(json) as { v?: unknown; answers?: unknown; since?: unknown; of?: unknown };
    if (s.v === 1 && typeof s.answers === 'object' && s.answers) {
      const answers = Object.entries(s.answers).filter((a): a is [string, string] => typeof a[1] === 'string' && a[1] !== '');
      return {
        answers: Object.fromEntries(answers),
        since: typeof s.since === 'number' ? s.since : 0,
        of: typeof s.of === 'string' ? s.of : null,
      };
    }
  } catch {
    /* not JSON */
  }
  return { answers: {}, since: 0, of: null };
}

/** Everything saved for a pack, by exercise, that counts for `file`'s exercises as they are now. */
export async function loadPractice(packId: string, file: ExercisesFile | null): Promise<Map<string, SavedExercise>> {
  await writes;
  const [states, attempts] = await Promise.all([
    db().select<{ exercise: string; json: string }>(
      'SELECT exercise_id AS exercise, state_json AS json FROM practice WHERE pack_id = ?',
      [packId],
    ),
    db().select<{ id: number; exercise: string; slot: string; got: number; answer: string }>(
      `SELECT id, exercise_id AS exercise, slot, correct AS got, answer FROM attempts
        WHERE id IN (SELECT MAX(id) FROM attempts WHERE pack_id = ? GROUP BY exercise_id, slot)`,
      [packId],
    ),
  ]);
  const saved = new Map<string, SavedExercise>();
  const since = new Map<string, number>();
  const now = new Map<string, Exercise>();
  for (const section of file?.sections ?? []) for (const ex of section.exercises) now.set(ex.id, ex);
  for (const s of states) {
    const state = readState(s.json);
    const ex = now.get(s.exercise);
    if (ex && state.of !== null && state.of !== fingerprint(ex)) {
      // None of its attempts count either.
      since.set(s.exercise, Infinity);
      continue;
    }
    saved.set(s.exercise, { answers: state.answers, checked: {} });
    since.set(s.exercise, state.since);
  }
  for (const a of attempts) {
    if (a.id <= (since.get(a.exercise) ?? 0)) continue;
    const checked: Checked = saved.get(a.exercise)?.checked ?? {};
    checked[a.slot] = { got: a.got, answer: a.answer };
    if (!saved.has(a.exercise)) saved.set(a.exercise, { answers: {}, checked });
  }
  return saved;
}
