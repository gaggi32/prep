// Many pages as one short document. Nothing is rewritten: each page is split
// into numbered passages, Claude names the ones to keep, and those are copied
// word for word. So nothing can be made up, and a page can't add anything.

/** A page as it was read. `text` is Markdown. */
export type Source = { id: string; title: string; url: string; text: string };

export type Passage = {
  /** How Claude names it. Over all pages, so a number means only one thing. */
  n: number;
  /** Its page. */
  source: string;
  text: string;
  /** 1 to 6 for a heading, else 0. */
  level: number;
  /** Numbers of the headings it is under, outermost first. */
  under: number[];
};

/** Longer lists are split between their items. */
const MAX_LIST = 1200;
/** A shorter text can mean something else elsewhere ("Answer: yes"). */
const MIN_REPEAT = 80;
/** But not on so many pages: that is a menu or a notice. */
const MANY = { pages: 4, share: 0.3 };
/** In characters, about 25,000 words. A longer document is split between pages. */
export const MAX_DOCUMENT = 160_000;

const FENCE = /^\s*(`{3,}|~{3,})/;

/** Its blocks. Code and formulas stay whole, also with empty lines in them. */
export function blocks(text: string): string[] {
  const found: string[] = [];
  let lines: string[] = [];
  /** What ends the block that is open now. */
  let until: string | null = null;
  const flush = () => {
    const block = lines.join('\n').replace(/^\n+|\s+$/g, '');
    if (block.trim()) found.push(block);
    lines = [];
  };
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const mark = FENCE.exec(line)?.[1] ?? (line.trim() === '$$' ? '$$' : null);
    if (until !== null) {
      lines.push(line);
      // A fence ends with at least as many of the same, and nothing after it.
      const ends = until === '$$' ? line.trim() === '$$' : line.trim().startsWith(until) && /^(`+|~+)$/.test(line.trim());
      if (ends) {
        until = null;
        flush();
      }
      continue;
    }
    if (mark) {
      // In a list it belongs to its item.
      if (!/^\s/.test(line)) flush();
      until = mark;
    } else if (/^#{1,6}\s/.test(line)) {
      flush();
      found.push(line.trim());
      continue;
    } else if (!line.trim()) {
      flush();
      continue;
    }
    lines.push(line);
  }
  flush();
  return found.flatMap(splitList);
}

/** A long list, between its outermost items. */
function splitList(block: string): string[] {
  const isItem = (line: string) => /^([-*]|\d+[.)])\s/.test(line);
  if (block.length <= MAX_LIST || !isItem(block) || FENCE.test(block)) return [block];
  const parts: string[] = [];
  let part = '';
  for (const line of block.split('\n')) {
    if (isItem(line) && part.length + line.length > MAX_LIST) {
      parts.push(part);
      part = line;
    } else part = part ? `${part}\n${line}` : line;
  }
  return [...parts, part];
}

/** Links as their text: an address is of no use in a document, and can have a key. */
export function withoutAddresses(text: string): string {
  if (FENCE.test(text)) return text;
  return text.replace(/\[([^\]]*)\]\([^)\s]*\)/g, '$1').replace(/<?\bhttps?:[^\s<>]*>?/gi, '');
}

const keyOf = (text: string) => text.toLowerCase().replace(/\s+/g, ' ').trim();

/**
 * The passages of all pages, without what is there again. The first of each is
 * always kept, so nothing is lost. `repeated` counts what was left out.
 */
export function passages(sources: Source[]): { passages: Passage[]; repeated: number } {
  const pages = sources.map((source) => ({ source, texts: blocks(source.text).map(withoutAddresses).filter((t) => t.trim()) }));
  const on = new Map<string, number>();
  for (const { texts } of pages) for (const key of new Set(texts.map(keyOf))) on.set(key, (on.get(key) ?? 0) + 1);
  const many = Math.max(MANY.pages, pages.length * MANY.share);

  const found: Passage[] = [];
  /** The page each text was first on. Twice on one page can be meant. */
  const first = new Map<string, string>();
  let repeated = 0;
  for (const { source, texts } of pages) {
    const open: { n: number; level: number }[] = [];
    for (const text of texts) {
      const level = /^(#{1,6})\s/.exec(text)?.[1]?.length ?? 0;
      const key = keyOf(text);
      const before = first.get(key);
      // Headings stay: what is under them can be new. Alone, they aren't kept.
      if (level === 0 && before !== undefined && before !== source.id && (key.length >= MIN_REPEAT || on.get(key)! >= many)) {
        repeated++;
        continue;
      }
      if (before === undefined) first.set(key, source.id);
      if (level > 0) while (open.length > 0 && open.at(-1)!.level >= level) open.pop();
      const n = found.length + 1;
      found.push({ n, source: source.id, text, level, under: open.map((h) => h.n) });
      if (level > 0) open.push({ n, level });
    }
  }
  return { passages: found, repeated };
}

/**
 * What else has to be kept so that it can be understood: the headings above,
 * and what belongs together, such as "The types are:" and its list.
 * A heading by itself says nothing and is left out.
 */
export function withContext(all: Passage[], keep: Set<number>): Set<number> {
  const at = (n: number) => all[n - 1];
  const texts = new Set([...keep].filter((n) => at(n)?.level === 0));
  const introduces = (p: Passage | undefined, next: Passage | undefined) =>
    p !== undefined && next !== undefined && p.source === next.source && p.level === 0 && next.level === 0 && /:(\*\*|\*|_)?$/.test(p.text.trim());
  for (const n of [...texts]) {
    for (let i = n; introduces(at(i - 1), at(i)); i--) texts.add(i - 1);
    for (let i = n; introduces(at(i), at(i + 1)); i++) texts.add(i + 1);
  }
  const whole = new Set(texts);
  for (const n of texts) for (const heading of at(n)!.under) whole.add(heading);
  return whole;
}

const oneLine = (text: string) => text.replace(/[\\`*_[\]<>|$#\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
const count = (text: string) => text.split(/\s+/).filter(Boolean).length;

export type Document = { text: string; sources: string[] };

/**
 * The kept passages as documents: pages in `order`, others after them as they
 * were found. `url` has been cleaned (cleanUrl).
 */
export function assemble(title: string, sources: Source[], all: Passage[], keep: Set<number>, order: string[]): Document[] {
  const kept = withContext(all, keep);
  const rank = new Map(order.map((id, i) => [id, i]));
  const sorted = [...sources].sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || 0);
  const documents: Document[] = [];
  const head = `# ${oneLine(title) || 'Course materials'}\n`;
  for (const source of sorted) {
    const mine = all.filter((p) => p.source === source.id && kept.has(p.n));
    if (mine.length === 0) continue;
    const name = oneLine(source.title) || 'Untitled';
    // Below the page's own title, which its first heading often repeats.
    const body = mine
      .filter((p, i) => !(i === 0 && p.level > 0 && oneLine(p.text.replace(/^#+\s/, '')) === name))
      .map((p) => (p.level > 0 ? `${'#'.repeat(Math.min(6, p.level + 2))} ${p.text.replace(/^#+\s+/, '')}` : p.text));
    const part = `\n## ${name}\n\n${source.url ? `Source: <${source.url}>\n\n` : ''}${body.join('\n\n')}\n`;
    const last = documents.at(-1);
    if (last && last.text.length + part.length <= MAX_DOCUMENT) {
      last.text += part;
      last.sources.push(source.id);
    } else documents.push({ text: head + part, sources: [source.id] });
  }
  return documents;
}

/** How much shorter it became, for the user. Only what is on these pages counts. */
export function words(sources: Source[], all: Passage[], keep: Set<number>): { before: number; after: number } {
  const kept = withContext(all, keep);
  const ids = new Set(sources.map((s) => s.id));
  const sum = (texts: string[]) => texts.reduce((n, text) => n + count(text), 0);
  return {
    before: sum(sources.map((s) => blocks(s.text).map(withoutAddresses).join('\n'))),
    after: sum(all.filter((p) => ids.has(p.source) && kept.has(p.n)).map((p) => p.text)),
  };
}

/**
 * Parts that are small enough for one question each. Only a page that is too
 * long by itself is split, and then its headings are said again by `under`.
 */
export function batches(all: Passage[], max: number): Passage[][] {
  const found: Passage[][] = [];
  let part: Passage[] = [];
  let size = 0;
  const flush = () => {
    if (part.length > 0) found.push(part);
    part = [];
    size = 0;
  };
  const pages = new Map<string, Passage[]>();
  for (const p of all) pages.set(p.source, [...(pages.get(p.source) ?? []), p]);
  for (const page of pages.values()) {
    const whole = page.reduce((n, p) => n + p.text.length, 0);
    if (size + whole > max) flush();
    for (const p of page) {
      if (size > 0 && size + p.text.length > max) flush();
      part.push(p);
      size += p.text.length;
    }
  }
  flush();
  return found;
}
