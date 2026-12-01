// The search: one at a time, saved after every step. It never starts or goes on
// without the user. Prep has a copy of this file, so nothing here is the
// browser's own: that comes in with `App`.

import { moodle } from '../adapters/moodle';
import { get, type Deps as Net, type Got } from '../core/fetch';
import { score, wanted } from '../core/find';
import { endingOf, looksLikeFile, nameFromUrl, newItem, safeName, type Item } from '../core/items';
import { combine } from '../core/markdown';
import { sha256 } from '../core/protocol';
import {
  DEPTH, newScan, PAGES, restored, runScan, type Adapter, type Deps, type PageContent, type Scan,
} from '../core/scan';
import { Told } from '../core/told';
import { cleanUrl, inScope, isTooWide, pageKey, scopeFor, webUrl, type Scope } from '../core/urls';
import type { ScanState } from '../messages';
import * as db from './db';

const ADAPTERS: Adapter[] = [moodle];
const MAX_PAGE = 10 * 1024 * 1024;

type App = {
  net: Net;
  /** Milliseconds without anything from the site, when not the usual. */
  quiet?: number;
  parse: (got: Got, whole: boolean) => Promise<PageContent>;
  /** Rejects when `signal` ends it. */
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
  /** A search begins. What comes back is called at its end. */
  begin: () => () => void | Promise<void>;
  noAccess: string;
  types: () => string[];
  maxFile: () => number;
  changed: () => void;
  fromLink: (url: URL, label: string, group: string) => db.Found;
  /** This scan is over: it has found all it could, or the user ended it. */
  done: (id: string) => Promise<void>;
};

const hashOf = (text: string) => sha256(new Blob([text]));

export class Scans {
  #last: Scan | null = null;
  #run: AbortController | null = null;

  constructor(private readonly app: App) {}

  get isRunning(): boolean {
    return this.#run !== null;
  }

  async restore() {
    const kept = await db.getScan();
    this.#last = kept ? restored(kept) : null;
  }

  state(): ScanState | null {
    if (!this.#last) return null;
    const { queue, seen: _, ...rest } = this.#last;
    return { ...rest, start: cleanUrl(rest.start), waiting: queue.length };
  }

  /** What it would cover: a Moodle course, or the folder of the page. */
  #part(start: URL): Scope {
    return ADAPTERS.map((a) => a.scope?.(start)).find((s) => s) ?? scopeFor(start);
  }

  /** `part`: there is something smaller than the whole website. */
  place(address: string): { start: string; part: boolean } | null {
    const start = webUrl(address);
    return start && { start: start.href, part: !isTooWide(this.#part(start)) };
  }

  /** Whether the last scan is over and was about this page too. */
  covers(address: string): boolean {
    const url = webUrl(address);
    const last = this.#last;
    if (!url || !last || (last.state !== 'done' && last.state !== 'stopped')) return false;
    // A platform's scope is wider than one course: there, it has to have seen the page.
    return inScope(url, last.scope) && (!last.scope.adapter || last.scope.wholeSite === true || last.seen.includes(pageKey(url)));
  }

  /** `before` is told the scan's id before it begins. */
  async start(address: string, whole: boolean, find = '', before: (id: string) => Promise<void> = async () => {}): Promise<void> {
    if (this.#run) throw new Told('A scan is running already.');
    const start = webUrl(address);
    if (!start) throw new Told('Open a website first: a scan starts at the page you are on.');
    if (!(await this.app.net.hasAccess(start))) throw new Told(this.app.noAccess);
    const part = this.#part(start);
    // At the top of a site, its folder is all of it.
    const all = whole || isTooWide(part);
    const scope: Scope = all ? { ...part, path: part.adapter ? part.path : '/', wholeSite: true } : part;
    // All of its pages, up to the hard limits. `missed` says when there are more.
    const scan = newScan(start, scope, DEPTH.max, PAGES.max, find, true);
    // What fitted an earlier search says nothing about this one.
    await db.changeItems((await db.listItems()).filter((i) => i.score !== undefined).map((i) => i.id), { score: undefined });
    await before(scan.id);
    this.#go(scan);
  }

  #get(url: URL, scope: Scope, signal?: AbortSignal): Promise<Got> {
    return get(url, this.app.net, {
      types: this.app.types(),
      max: Math.max(MAX_PAGE, this.app.maxFile()),
      allowed: (to) => inScope(to, scope) || (to.origin === scope.origin && looksLikeFile(to, this.app.types())),
      ...(this.app.quiet ? { quiet: this.app.quiet } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /** What the last search couldn't get to. */
  get missed(): { more: boolean; failed: number; needsBrowser: number } {
    const { incomplete = [], skipped } = this.#last ?? {};
    return { more: incomplete.length > 0, failed: skipped?.failed ?? 0, needsBrowser: skipped?.needsBrowser ?? 0 };
  }

  async resume(): Promise<void> {
    if (this.#run) throw new Told('A scan is running already.');
    const last = this.#last;
    if (!last || !['paused', 'interrupted', 'sign_in'].includes(last.state)) throw new Told('There is no scan to go on with.');
    if (!(await this.app.net.hasAccess(new URL(last.start)))) throw new Told(this.app.noAccess);
    this.#go(last);
  }

  halt(how: 'pause' | 'stop') {
    this.#run?.abort(how);
  }

  async stop() {
    if (this.#run) return this.halt('stop');
    if (!this.#last || this.#last.state === 'done' || this.#last.state === 'stopped') return;
    this.#last.state = 'stopped';
    await db.saveScan(this.#last);
    await this.app.done(this.#last.id);
  }

  async clear() {
    if (this.#run) throw new Told('Stop the scan first.');
    this.#last = null;
    await db.clearHistory();
  }

  /** Runs on after its answer: the panel is told of every step. */
  #go(scan: Scan) {
    const run = new AbortController();
    this.#run = run;
    this.#last = scan;
    const end = this.app.begin();
    void runScan(scan, this.#deps(run.signal), run.signal)
      .catch(async () => {
        // Such as a full disk. It can go on from its last saved step.
        scan.state = 'paused';
        scan.problem = 'internal';
      })
      .finally(async () => {
        this.#run = null;
        await end();
        // Not when it is paused or signed out: then it is the user's turn.
        if (scan.state === 'done' || scan.state === 'stopped') await this.app.done(scan.id).catch(() => {});
        this.app.changed();
      });
  }

  #deps(signal: AbortSignal): Deps {
    const search = this.#last?.id ?? '';
    /** It isn't in the list before it is chosen. */
    const add = async ({ item, data }: db.Found) => {
      await db.addItems([{ item: { ...item, search, place: 'found' }, ...(data ? { data } : {}) }]);
      this.app.changed();
    };
    /** The items that have this address already. */
    const known = async (url: URL) => {
      const keys = new Set([pageKey(url), pageKey(new URL(cleanUrl(url.href) || url.href))]);
      return (await db.listItems()).filter((i) => {
        const at = webUrl(i.url);
        return at && keys.has(pageKey(at));
      });
    };
    /** What changed since the last time; it is remembered for the next. */
    const compare = async (url: URL, content: string | null): Promise<Item['status']> => {
      const key = await hashOf(pageKey(url));
      const before = await db.getHistory(key);
      // A link alone doesn't say whether its file changed.
      await db.saveHistory(key, content ?? before ?? '');
      return before && content !== null && before !== content ? 'changed' : 'new';
    };
    const want = wanted(this.#last?.find ?? '');
    const fits = (texts: string[], type: string) => ({ search, ...(want.length > 0 ? { score: score(want, texts, type) } : {}) });
    return {
      adapters: ADAPTERS,
      get: (url, scan) => this.#get(url, scan.scope, signal),
      parse: this.app.parse,
      looksLikeFile: (url) => looksLikeFile(url, this.app.types()),
      onPage: async (got, page) => {
        const status = await compare(got.url, await hashOf(page.text));
        // One that is in Prep already has no text here any more.
        const old = (await known(got.url)).filter((i) => i.kind === 'page' && !i.made && i.status !== 'sent');
        const how = fits([page.title, page.text.slice(0, 20_000)], 'page');
        // Known and the same: it may fit what is looked for now.
        if (old.length > 0 && status !== 'changed') return db.changeItems(old.map((i) => i.id), how);
        if (!page.text && !page.needsBrowser) return;
        const item = newItem({ kind: 'page', group: page.title, title: page.title, url: got.url.href, type: 'md', status, ...how });
        if (page.needsBrowser) return add({ item: { ...item, status: 'unsupported', problem: 'needs_browser' } });
        // What wasn't sent yet is replaced by how it is now.
        await db.removeItems(old.map((i) => i.id));
        await add({
          item,
          data: new Blob([combine([{ title: page.title, url: cleanUrl(got.url.href), text: page.text }])], { type: 'text/markdown' }),
        });
      },
      onFile: async (url, link, page) => {
        await compare(url, null);
        const ending = endingOf(url);
        const isImage = link.media === 'image';
        const how = fits([link.label, nameFromUrl(url), link.section, page], isImage ? 'image' : ending);
        const old = await known(url);
        if (old.length > 0) return db.changeItems(old.map((i) => i.id), how);
        const group = link.section || page;
        if (!isImage) {
          const found = this.app.fromLink(url, link.label, group);
          return add({ ...found, item: { ...found.item, ...how } });
        }
        const type = ['png', 'jpg', 'jpeg'].includes(ending) ? ending : '';
        const title = link.label || nameFromUrl(url) || 'Picture';
        await add({ item: newItem({ kind: 'image', group, title, url: url.href, type, ...how }) });
      },
      onFoundFile: async (got) => {
        const status = await compare(got.url, await sha256(got.data));
        const old = await known(got.url);
        const name = safeName(got.name, got.type);
        const how = fits([got.name], got.type);
        if (old.length > 0 && status !== 'changed') return db.changeItems(old.map((i) => i.id), how);
        await db.removeItems(old.filter((i) => i.status !== 'sent').map((i) => i.id));
        const item = newItem({ kind: 'file', group: 'Files', title: name, name, url: got.url.href, type: got.type, status, ...how });
        await add({ item, data: got.data });
      },
      onFailed: async (url, problem) => {
        if ((await known(url)).length > 0) return;
        const title = url.pathname.split('/').pop() || url.hostname;
        const item = newItem({ kind: 'page', group: 'Could not be opened', title, url: url.href });
        await add({ item: { ...item, status: 'unsupported', problem } });
      },
      save: async (scan) => {
        await db.saveScan(scan);
        this.app.changed();
      },
      wait: this.app.wait,
    };
  }
}
