// The chat: the user says what they need, the website is searched, and what
// was found becomes one document and few files.
//
// A search starts without another click. What starts it is the user's message:
// Claude plans it without seeing anything of a website (core/ask.ts). Nothing
// goes to Prep's Web imports here. Prep has a copy of this file, so nothing
// here is the browser's own: that comes in with `App`.

import { canChoose, chooseQuestions, pickQuestions, planQuestion, readChoice, readPick, readPlan, type Question } from '../core/ask';
import { assemble, passages, words, type Document, type Passage, type Source } from '../core/condense';
import { newItem, type Item } from '../core/items';
import { PrepError } from '../core/protocol';
import { Told } from '../core/told';
import { cleanUrl, webUrl } from '../core/urls';
import type { ChatState, Said } from '../messages';
import * as db from './db';

/** Questions about passages for one message. Pages that fit better come first. */
const MAX_PARTS = 12;

/** Where a search would start, and whether there is something smaller than the whole website. */
export type Place = { start: string; part: boolean };

/** What a search couldn't get to. */
type Missed = { more: boolean; failed: number; needsBrowser: number };

type App = {
  /** Claude's reply to a question. It ends with `signal`. */
  claude: (question: Question, signal: AbortSignal) => Promise<unknown>;
  failed: (err: unknown) => void;
  /** Said when a search needs a website and there is none. */
  noPlace: string;
  missed: () => Missed;
  /** The last search is over and covered this page. */
  covers: (start: string) => boolean;
  isSearching: () => boolean;
  /** `before` is told the search's id before it begins. */
  search: (start: string, whole: boolean, find: string, before: (id: string) => Promise<void>) => Promise<void>;
  changed: () => void;
};

/** `sort`: choosing and putting together. `halted`: that ended early, and can go on. */
type Task = { search: string; start: string; wants: string; title: string; step: 'search' | 'sort' | 'halted' | 'done' };
export type Kept = { said: Said[]; task?: Task };

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

export class Chat {
  #kept: Kept = { said: [] };
  #run: AbortController | null = null;
  #progress: ChatState['progress'] = null;
  /** The search ended while something else was asked. */
  #due = false;

  constructor(private readonly app: App) {}

  async restore() {
    const kept = await db.getChat();
    // One from before there were tasks has nothing to go on with.
    this.#kept = { said: kept?.said ?? [], ...(kept?.task ? { task: kept.task } : {}) };
    const { said, task } = this.#kept;
    const isCut = task?.step === 'sort' || said.at(-1)?.role === 'user';
    if (task?.step === 'sort') task.step = 'halted';
    // The worker was stopped in the middle.
    if (isCut) await this.#say(task?.step === 'halted' ? 'That was interrupted.' : 'That was interrupted. Ask again.', 'problem');
  }

  get state(): ChatState {
    const { said, task } = this.#kept;
    return { said, asking: this.#run !== null, progress: this.#progress, canGoOn: task?.step === 'halted' && this.#run === null };
  }

  async #save() {
    // Only the end of a long one is shown, and only that is kept.
    this.#kept.said = this.#kept.said.slice(-60);
    await db.saveChat(this.#kept);
    this.app.changed();
  }

  /** `how` has no default: without one, what Claude says looked like a problem. */
  async #say(text: string, how: Said['how'] | null) {
    this.#kept.said.push({ role: 'assistant', text, ...(how ? { how } : {}) });
    await this.#save();
  }

  async clear() {
    this.stop();
    this.#run = null;
    this.#due = false;
    this.#progress = null;
    this.#kept = { said: [] };
    await this.#save();
  }

  stop() {
    this.#run?.abort();
  }

  /** Each goes on after this: the panel is told of every step. */
  async ask(text: string, place: Place | null) {
    if (this.#run) throw new Told('Wait a moment, or stop it first.');
    if (!text.trim()) throw new Told('Write what you need first.');
    const before = this.#kept.said.filter((s) => s.role === 'user').map((s) => s.text);
    this.#kept.said.push({ role: 'user', text: text.trim() });
    await this.#begin((signal) => this.#plan(text, before, place, signal));
  }

  async goOn() {
    if (this.#run || this.#kept.task?.step !== 'halted') throw new Told('There is nothing to go on with.');
    await this.#begin((signal) => this.#sort(signal));
  }

  /** The search is over, also when the user ended it early. */
  async searchDone(search: string) {
    if (this.#kept.task?.search !== search || this.#kept.task.step !== 'search') return;
    if (this.#run) this.#due = true;
    else await this.#begin((signal) => this.#sort(signal));
  }

  async #begin(work: (signal: AbortSignal) => Promise<void>) {
    const run = new AbortController();
    this.#run = run;
    await this.#save();
    void work(run.signal)
      .catch(async (err: unknown) => {
        // Cleared meanwhile: there is nothing to say it under.
        if (this.#run !== run) return;
        const { task } = this.#kept;
        if (task?.step === 'sort') task.step = 'halted';
        if (run.signal.aborted) return this.#say('Stopped. Nothing was changed.', 'problem');
        this.app.failed(err);
        // Only our own texts.
        await this.#say(err instanceof Told || err instanceof PrepError ? err.message : 'Something went wrong. Try again.', 'problem');
      })
      .catch(() => {})
      .finally(() => {
        if (this.#run !== run) return;
        this.#run = null;
        this.#progress = null;
        this.app.changed();
        if (!this.#due) return;
        this.#due = false;
        void this.#begin((signal) => this.#sort(signal));
      });
  }

  /** Nothing is changed after it was stopped. */
  #check(signal: AbortSignal) {
    if (signal.aborted) throw new PrepError('cancelled');
  }

  async #claude<T>(question: Question, signal: AbortSignal, read: (reply: unknown) => T): Promise<T> {
    for (let tries = 1; ; tries++) {
      this.#check(signal);
      try {
        const reply = await this.app.claude(question, signal);
        this.#check(signal);
        return read(reply);
      } catch (err) {
        // Once more when the answer made no sense. A part is never just left out.
        if (tries > 1 || !(err instanceof PrepError) || err.code !== 'claude_failed') throw err;
      }
    }
  }

  async #plan(text: string, before: string[], place: Place | null, signal: AbortSignal) {
    const { task } = this.#kept;
    const isSearching = this.app.isSearching() && task?.step === 'search';
    // During a search, and somewhere that isn't a website, it is about what there is.
    const searched = task !== undefined && (isSearching || place === null || this.app.covers(place.start));
    const host = webUrl(place?.start ?? task?.start ?? '')?.host ?? '';
    const plan = await this.#claude(planQuestion(text, before, host, place?.part ?? false, searched), signal, readPlan);
    this.#check(signal);
    if (plan.do === 'talk') return this.#say(plan.text, null);

    const { wants, title } = plan;
    if (task && searched && plan.do === 'choose') {
      Object.assign(task, { wants, title: title || task.title });
      await this.#say(plan.text, null);
      // While it searches, only what is chosen at its end is another.
      if (task.step !== 'search') await this.#sort(signal);
      return;
    }
    if (this.app.isSearching()) throw new Told('The search is still going on. End it first, then ask for another one.');
    if (!place) throw new Told(this.app.noPlace);
    await this.app.search(place.start, plan.whole, plan.find, async (search) => {
      this.#kept.task = { search, start: place.start, wants, title, step: 'search' };
      await this.#say(plan.text, null);
    });
  }

  /** Choose from what was found, and put it together. All of it, or nothing. */
  async #sort(signal: AbortSignal) {
    const { task } = this.#kept;
    if (!task) return;
    task.step = 'sort';
    await this.#save();
    const progress = (step: 'choose' | 'pick', done: number, all: number) => {
      this.#progress = { step, done, all };
      this.app.changed();
    };

    const found = (await db.listItems()).filter((i) => i.search === task.search && !i.out && canChoose(i));
    // What fits best first, in case there is too much.
    const items = found.filter((i) => i.kind !== 'page' || i.stored).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    const notes = new Map<string, string>();
    for (const item of items) if (item.kind === 'page') notes.set(item.id, (await this.#textOf(item, 8000)) ?? '');
    const choices = chooseQuestions(task.wants, items, notes);
    const chosen = new Set<string>();
    for (const [i, { question, ids }] of choices.entries()) {
      progress('choose', i, choices.length);
      for (const id of await this.#claude(question, signal, (reply) => readChoice(reply, ids))) chosen.add(id);
    }

    const sources: Source[] = [];
    for (const item of items.filter((i) => i.kind === 'page' && chosen.has(i.id))) {
      const text = await this.#textOf(item);
      if (text) sources.push({ id: item.id, title: item.title, url: cleanUrl(item.url), text });
    }
    const { passages: all, repeated } = passages(sources);
    const parts = pickQuestions(task.wants, sources, all);
    const keep = new Set<number>();
    const order: string[] = [];
    for (const [i, { question, pages, numbers }] of parts.slice(0, MAX_PARTS).entries()) {
      progress('pick', i, Math.min(parts.length, MAX_PARTS));
      const picked = await this.#claude(question, signal, (reply) => readPick(reply, pages, numbers));
      for (const n of picked.keep) keep.add(n);
      order.push(...picked.order.filter((id) => !order.includes(id)));
    }
    const read = new Set(parts.slice(0, MAX_PARTS).flatMap((p) => p.pages));
    const unread = new Set(parts.slice(MAX_PARTS).flatMap((p) => p.pages).filter((id) => !read.has(id))).size;
    const documents = assemble(task.title, sources, all, keep, order);
    this.#check(signal);

    await this.#put(task, documents, found, chosen);
    task.step = 'done';
    const files = items.filter((i) => i.kind !== 'page' && chosen.has(i.id)).length;
    const pages = items.filter((i) => i.kind === 'page').length;
    await this.#say(summary({ missed: this.app.missed(), documents, files, pages, sources, all, keep, repeated, unread, listed: items.filter((i) => i.kind === 'file').length }), 'result');
  }

  /** The text of a page, without the title and link that were put before it. */
  async #textOf(item: Item, max?: number): Promise<string | null> {
    const data = await db.getBlob(item.id);
    if (!data) return null;
    const text = await (max ? data.slice(0, max) : data).text();
    return text.replace(/^# [^\n]*\n+(Source: <[^>\n]*>\n+)?/, '').trim();
  }

  async #put(task: Task, documents: Document[], found: Item[], chosen: Set<string>) {
    const used = new Set(documents.flatMap((d) => d.sources));
    const ids = (test: (item: Item) => boolean) => found.filter(test).map((i) => i.id);
    const old = (await db.listItems()).filter((i) => i.made && i.status !== 'sent').map((i) => i.id);
    const name = task.title || webUrl(task.start)?.host || 'Course materials';
    const made = documents.map(({ text }, i): db.Found => {
      const title = documents.length > 1 ? `${name} (part ${i + 1})` : name;
      const item = newItem({ kind: 'page', group: 'Made from what was found', title, url: cleanUrl(task.start), type: 'md', selected: true });
      return { item: { ...item, made: true }, data: new Blob([text], { type: 'text/markdown' }) };
    });
    // First the new ones: stopped in between, there is too much and not too little.
    await db.addItems(made);
    await db.removeItems(old);
    // A page the user added by themselves stays as it is.
    await db.changeItems(ids((i) => i.kind === 'page' && i.place !== undefined && used.has(i.id)), { place: 'used', selected: false });
    await db.changeItems(ids((i) => i.kind === 'page' && i.place !== undefined && !used.has(i.id)), { place: 'found', selected: false });
    await db.changeItems(ids((i) => i.kind !== 'page' && chosen.has(i.id)), { place: undefined, selected: true });
    await db.changeItems(ids((i) => i.kind !== 'page' && i.place !== undefined && !chosen.has(i.id)), { place: 'found', selected: false });
    // Chosen before, and not any more.
    await db.changeItems(ids((i) => i.kind !== 'page' && i.place === undefined && !chosen.has(i.id)), { place: 'found', selected: false });
  }
}

/** What came of it, in our own words. */
function summary(r: { missed: Missed; documents: Document[]; files: number; pages: number; sources: Source[]; all: Passage[]; keep: Set<number>; repeated: number; unread: number; listed: number }): string {
  const used = new Set(r.documents.flatMap((d) => d.sources)).size;
  // Not the pictures: most of them are only decoration.
  const looked = `I looked at ${count(r.pages, 'page')}${r.listed > 0 ? ` and ${count(r.listed, 'file')}` : ''}`;
  // What was left out isn't listed anywhere, so it has to be said here.
  const { missed } = r;
  const notes = [
    r.unread > 0 && `${count(r.unread, 'page')} that may fit were too many to read. Ask for less at once to include them.`,
    missed.more && 'There is more than one search can go through. Start on a smaller part of the website to get the rest.',
    missed.failed > 0 && `${count(missed.failed, 'page')} could not be opened.`,
    missed.needsBrowser > 0 && `${count(missed.needsBrowser, 'page')} could not be read: without a browser, there is nothing in ${missed.needsBrowser === 1 ? 'it' : 'them'}.`,
  ].filter(Boolean);
  const more = notes.length > 0 ? `\n\n${notes.join('\n')}` : '';
  if (used + r.files === 0) return `${looked}, but nothing fits. Say it in other words, or ask me to search the whole website.${more}`;
  const { before, after } = words(r.sources.filter((s) => r.documents.some((d) => d.sources.includes(s.id))), r.all, r.keep);
  const parts = [used > 0 && count(r.documents.length, 'document'), r.files > 0 && count(r.files, 'file')].filter(Boolean).join(' and ');
  const from = used > 0 ? ` The text is from ${count(used, 'page')}, word for word: ${after.toLocaleString('en')} of their ${count(before, 'word')}${r.repeated ? ', and nothing twice' : ''}.` : '';
  return `${looked}. This is what you need: ${parts}.${from}${more}`;
}
