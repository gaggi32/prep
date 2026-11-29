// What the top sheet of a pack's stack shows: the guide's title and its first
// sections, as plain text.

export type Glance = { title: string | null; sections: string[] };

/** A heading's text without "{{term}}" and Markdown's bold, italic and code marks. */
export const bare = (s: string) =>
  s
    .replace(/\{\{.*?\}\}/g, '')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

export function glance(guide: string, sections = 4): Glance {
  const lines = guide.split(/\r?\n/);
  const heads = (mark: string) =>
    lines.filter((l) => l.startsWith(`${mark} `)).map((l) => bare(l.slice(mark.length))).filter(Boolean);
  return { title: heads('#')[0] ?? null, sections: heads('##').slice(0, sections) };
}
