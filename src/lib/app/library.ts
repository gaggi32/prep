// The library's order: how packs are sorted, and their groups by subject.

import type { PackRow } from '@/lib/store/packs';

/** LIBRARY_SORTS in settings.rs. */
export const SORTS = ['exam', 'recent', 'name'] as const;
export type Sort = (typeof SORTS)[number];

type Sortable = Pick<PackRow, 'title' | 'subject' | 'usedAt'>;

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

/** `packs` as listPacks gives them, which is the order by exam. */
export function sortPacks<P extends Sortable>(packs: P[], sort: Sort): P[] {
  if (sort === 'recent') return packs.toSorted((a, b) => (a.usedAt < b.usedAt ? 1 : a.usedAt > b.usedAt ? -1 : 0));
  if (sort === 'name') return packs.toSorted((a, b) => byName(a.title, b.title));
  return packs;
}

/** `key` tells groups apart, also as what is folded up; "" has the packs without a subject. */
export type Group<P> = { key: string; subject: string; packs: P[] };

/**
 * Sorted packs by subject, whatever its case. The group with the first pack
 * comes first (by name: the first subject), the packs without one last.
 */
export function groupPacks<P extends Sortable>(sorted: P[], sort: Sort): Group<P>[] {
  const groups = new Map<string, Group<P>>();
  for (const pack of sorted) {
    const subject = pack.subject.trim();
    const key = subject.toLowerCase();
    const group = groups.get(key) ?? { key, subject, packs: [] };
    group.packs.push(pack);
    groups.set(key, group);
  }
  const all = [...groups.values()];
  if (sort === 'name') all.sort((a, b) => byName(a.subject, b.subject));
  return [...all.filter((g) => g.key), ...all.filter((g) => !g.key)];
}
