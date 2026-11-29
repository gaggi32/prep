// What an exercise asks and which answers are right, as a short text. Saved
// with a student's results (lib/store/practice.ts): when Claude changes an
// exercise but keeps its id, they were for another question and don't count.
//
// Results are lost when this gives something else for the same exercise: a
// field added to the schema with a default would. A test holds it still.

import type { Exercise } from './schema';

/** They explain, but decide nothing: changing them keeps the results. */
const ASIDE = new Set(['id', 'title', 'objectives', 'hint', 'explain', 'fix', 'calc', 'rubric']);

/** JSON with sorted keys, without those. */
function plain(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(plain).join()}]`;
  if (typeof value !== 'object' || value === null) return JSON.stringify(value) ?? 'null';
  const fields = Object.entries(value)
    .filter(([key, v]) => !ASIDE.has(key) && v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${fields.map(([key, v]) => `${JSON.stringify(key)}:${plain(v)}`).join()}}`;
}

/** cyrb53: 53 bits, plenty to tell versions of one exercise apart. */
function hash(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

export const fingerprint = (ex: Exercise): string => hash(plain(ex));
