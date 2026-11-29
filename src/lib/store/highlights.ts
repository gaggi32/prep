// The highlights in a pack's study guide. Only this file knows the JSON in
// `anchor_json`: { "v": 1, "text": …, "before": …, "after": …, "start": … }.

import { z } from 'zod';

import type { Anchor } from '@/lib/highlight/anchor';

import { db } from './db';

/** What tokens.css has a --pp-mark-… for. */
export const COLORS = ['yellow', 'green', 'pink'] as const;
export type Color = (typeof COLORS)[number];

export type Highlight = { id: number; color: Color; anchor: Anchor };

const anchorSchema = z.object({
  v: z.literal(1),
  text: z.string().min(1),
  before: z.string(),
  after: z.string(),
  start: z.number(),
});

/** A pack's, oldest first. One that can't be read is left out. */
export async function listHighlights(packId: string): Promise<Highlight[]> {
  const rows = await db().select<{ id: number; color: string; json: string }>(
    'SELECT id, color, anchor_json AS json FROM highlights WHERE pack_id = ? ORDER BY id',
    [packId],
  );
  return rows.flatMap(({ id, color, json }) => {
    try {
      const { v: _, ...anchor } = anchorSchema.parse(JSON.parse(json));
      return [{ id, color: COLORS.find((c) => c === color) ?? COLORS[0], anchor }];
    } catch {
      return [];
    }
  });
}

/** Adds one in the place of `covered`, which it lies over. Resolves to its id. */
export async function addHighlight(packId: string, color: Color, anchor: Anchor, covered: number[]): Promise<number> {
  const results = await db().batch([
    {
      sql: 'INSERT INTO highlights (pack_id, color, anchor_json, at) VALUES (?, ?, ?, ?)',
      params: [packId, color, JSON.stringify({ v: 1, ...anchor }), new Date().toISOString()],
    },
    ...covered.map((id) => ({ sql: 'DELETE FROM highlights WHERE id = ? AND pack_id = ?', params: [id, packId] })),
  ]);
  return results[0].lastInsertId;
}

export async function colorHighlight(id: number, color: Color): Promise<void> {
  await db().batch([{ sql: 'UPDATE highlights SET color = ? WHERE id = ?', params: [color, id] }]);
}

export async function removeHighlight(id: number): Promise<void> {
  await db().batch([{ sql: 'DELETE FROM highlights WHERE id = ?', params: [id] }]);
}
