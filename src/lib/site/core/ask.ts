// What Claude is asked, through Prep (ask.rs there). Three questions: what to
// do with the user's message (nothing of a website is in that one), which
// pages and files fit, and which passages to keep. The last two are answered
// with numbers only, and each answer is checked here again.

import { batches, type Passage, type Source } from './condense';
import type { Item } from './items';
import { PrepError } from './protocol';

export type Thing = { n: number; name: string; kind: string; section: string; note: string };
export type PageOf = { page: number; title: string; passages: [n: number, text: string][] };
export type Question =
  | { kind: 'plan'; now: string; before: string[]; host: string; part: boolean; searched: boolean }
  | { kind: 'choose'; wants: string; items: Thing[] }
  | { kind: 'pick'; wants: string; pages: PageOf[] };

/** `wants`: all that the user wants and doesn't want, over all messages. */
export type Plan = {
  do: 'search' | 'choose' | 'talk';
  whole: boolean;
  find: string;
  wants: string;
  title: string;
  text: string;
};

/** Prep's limits (ask.rs) are in bytes. These stay below them. */
export const MAX_TEXT = 1000;
const MAX_BEFORE = 10;
const MAX_FIELD = 400;
const MAX_NOTE = 300;
const MAX_ITEMS = 1000;
const MAX_BYTES = 380_000;
/** Claude judges a longer passage by its start. All of it is kept, or none. */
const MAX_PASSAGE = 3000;
/** In characters, for one question. Smaller ones are chosen from with more care. */
const MAX_PART = 60_000;

const bytes = (x: unknown) => new TextEncoder().encode(JSON.stringify(x)).length;
/** Cuts, but not in the middle of a character. */
const cut = (text: string, max: number) => [...text.slice(0, max * 2)].slice(0, max).join('');

/** Without the addresses in it: a link can have a key, and Claude needs none of them. */
const withoutLinks = (text: string) => text.replace(/\]\([^)\s]*\)?/g, ']').replace(/<?\bhttps?:[^\s<>]*>?/gi, '');

/** What can be chosen: not what is in Prep already, or can't be used. */
export const canChoose = (item: Item) => item.status !== 'sent' && item.status !== 'unsupported';

/** Only the user's own words, and where they are. */
export function planQuestion(now: string, before: string[], host: string, part: boolean, searched: boolean): Question {
  const said = before.map((t) => cut(t.trim(), MAX_TEXT)).filter(Boolean);
  return { kind: 'plan', now: cut(now.trim(), MAX_TEXT), before: said.slice(-MAX_BEFORE), host: cut(host, 250), part, searched };
}

/**
 * Questions about all of these items, in as many as it takes. `ids` has the
 * item each number stands for. `notes` has the start of a text by item id.
 */
export function chooseQuestions(wants: string, items: Item[], notes: Map<string, string>): { question: Question; ids: string[] }[] {
  const made: { question: Extract<Question, { kind: 'choose' }>; ids: string[] }[] = [];
  let size = Infinity;
  for (const item of items) {
    const thing = {
      name: cut(item.title === item.name || item.kind === 'page' ? item.title : `${item.name} (${item.title})`, MAX_FIELD),
      kind: item.kind === 'page' ? 'page' : item.type || item.kind,
      section: item.group === item.title ? '' : cut(item.group, MAX_FIELD),
      note: cut(withoutLinks(notes.get(item.id) ?? '').replace(/\s+/g, ' ').trim(), MAX_NOTE),
    };
    const more = bytes(thing) + 20;
    let last = made.at(-1);
    if (!last || size + more > MAX_BYTES || last.ids.length >= MAX_ITEMS) {
      last = { question: { kind: 'choose', wants: cut(wants, MAX_TEXT), items: [] }, ids: [] };
      made.push(last);
      size = 2 * MAX_TEXT;
    }
    size += more;
    last.ids.push(item.id);
    last.question.items.push({ n: last.ids.length, ...thing });
  }
  return made;
}

/** Questions about all passages. `pages` has the page each number stands for. */
export function pickQuestions(wants: string, sources: Source[], all: Passage[]): { question: Question; pages: string[]; numbers: Set<number> }[] {
  const titles = new Map(sources.map((s) => [s.id, s.title]));
  const shown = all.map((p) => ({ ...p, text: cut(withoutLinks(p.text), MAX_PASSAGE) }));
  return batches(shown, MAX_PART).map((part) => {
    const pages = [...new Set(part.map((p) => p.source))];
    return {
      question: {
        kind: 'pick',
        wants: cut(wants, MAX_TEXT),
        pages: pages.map((id, i) => ({
          page: i + 1,
          title: cut(titles.get(id) ?? '', MAX_FIELD),
          passages: part.filter((p) => p.source === id).map((p) => [p.n, p.text]),
        })),
      },
      pages,
      numbers: new Set(part.map((p) => p.n)),
    };
  });
}

// ---- answers ---------------------------------------------------------------------

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isText = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max;
/** Each number once, and only those that were asked about. */
const isNumbers = (x: unknown, known: (n: number) => boolean): x is number[] =>
  Array.isArray(x) && new Set(x).size === x.length && x.every((n) => Number.isInteger(n) && known(n as number));
const wrong = () => new PrepError('bad_message');

export function readPlan(x: unknown): Plan {
  if (!isObject(x) || x.kind !== 'plan') throw wrong();
  const { whole, find, wants, title, text } = x;
  if (x.do !== 'search' && x.do !== 'choose' && x.do !== 'talk') throw wrong();
  const right =
    typeof whole === 'boolean' && isText(find, 600) && isText(wants, 4000) && isText(title, 200) && isText(text, 4000) && text !== '';
  if (!right || (x.do !== 'talk' && !wants)) throw wrong();
  return { do: x.do, whole, find, wants, title, text };
}

/** The ids of what was chosen. */
export function readChoice(x: unknown, ids: string[]): string[] {
  if (!isObject(x) || x.kind !== 'choose' || !isNumbers(x.include, (n) => n >= 1 && n <= ids.length)) throw wrong();
  return x.include.map((n) => ids[n - 1]!);
}

/** The numbers of the passages to keep, and their pages in order. */
export function readPick(x: unknown, pages: string[], numbers: Set<number>): { keep: number[]; order: string[] } {
  if (!isObject(x) || x.kind !== 'pick') throw wrong();
  const { keep, order } = x;
  if (!isNumbers(keep, (n) => numbers.has(n)) || !isNumbers(order, (n) => n >= 1 && n <= pages.length)) throw wrong();
  return { keep, order: order.map((n) => pages[n - 1]!) };
}
