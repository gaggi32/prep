// @vitest-environment happy-dom
// Scans of an invented site that keeps a log of what it was asked for.

import { beforeEach, describe, expect, it } from 'vitest';

import { moodle } from '../adapters/moodle';
import { FetchError, type Got } from './fetch';
import { DEPTH, newScan, PAGES, PAUSE_MS, restored, runScan, type Deps, type Scan } from './scan';
import { inScope, isTooWide, scopeFor, type Scope } from './urls';

const ORIGIN = 'https://school.example';
const at = (path: string) => new URL(path, ORIGIN);
const links = (...paths: string[]) => paths.map((p) => `<a href="${p}">x</a>`).join('');

let site: Record<string, string | (() => string | Error)>;
let log: string[];
let waits: number[];
let files: string[];
let pages: string[];
let failed: string[];
let saved: Scan[];
let onGet: (path: string) => void;

beforeEach(() => {
  site = {};
  [log, waits, files, pages, failed, saved] = [[], [], [], [], [], []];
  onGet = () => {};
});

const deps: Deps = {
  adapters: [moodle],
  async get(url): Promise<Got> {
    const path = url.pathname + url.search;
    log.push(path);
    onGet(path);
    const found = site[path];
    const body = typeof found === 'function' ? found() : found;
    if (body instanceof Error) throw body;
    if (body === undefined) throw new FetchError('not_found');
    const type = body.startsWith('%PDF') ? 'pdf' : 'html';
    return { url, name: 'x', type, data: new Blob([body]), etag: '', modified: '' };
  },
  async parse(got) {
    const doc = new DOMParser().parseFromString(await got.data.text(), 'text/html');
    const found = [...doc.querySelectorAll('a')].map((a) => ({
      url: new URL(a.getAttribute('href')!, got.url).href,
      label: a.textContent ?? '',
      section: '',
    }));
    return { title: got.url.pathname, text: 'x', links: found, needsBrowser: false };
  },
  looksLikeFile: (url) => /\.pdf$/.test(url.pathname),
  onPage: async (got) => void pages.push(got.url.pathname + got.url.search),
  onFile: async (url) => void files.push(url.pathname),
  onFoundFile: async (got) => void files.push(got.url.pathname + got.url.search),
  onFailed: async (url, problem) => void failed.push(`${url.pathname} ${problem}`),
  save: async (scan) => void saved.push(structuredClone(scan)),
  async wait(ms, signal) {
    waits.push(ms);
    if (signal.aborted) throw new Error();
  },
};

const never = () => new AbortController().signal;
const scanOf = (path = '/course/', depth = 2, max = 100, scope: Partial<Scope> = {}) =>
  newScan(at(path), { ...scopeFor(at(path)), ...scope }, depth, max);

describe('a course scan', () => {
  it('opens each page in its scope once, slowly, and nothing else', async () => {
    site = {
      '/course/': links(
        '/course/a', '/course/a#part', '/course/a?utm_source=x', '/other/', '/course/../admin', 'https://evil.example/x',
        '/course/logout', '/course/delete?id=1', '/course/x?action=edit', '/course/enrol', '/course/quiz/attempt',
        '/course/submission', '/course/grades', '/course/messages', '/course/participants', '/login/', '/course/skip/me',
        '/files/one.pdf', 'https://evil.example/two.pdf',
      ),
      '/course/a': links('/course/', '/course/b', '/files/one.pdf'),
      '/course/b': links('/course/c'),
    };
    const scan = await runScan(scanOf('/course/', 2, 100, { exclude: ['/skip/'] }), deps, never());
    expect(log).toEqual(['/course/', '/course/a', '/course/b']);
    expect(files).toEqual(['/files/one.pdf']);
    expect(waits).toEqual([PAUSE_MS, PAUSE_MS]);
    expect(scan).toMatchObject({ state: 'done', opened: 3, files: 1, incomplete: ['depth'], skipped: { risky: 10 } });
  });

  it('says when it stopped at a limit', async () => {
    site['/course/'] = links('/course/1', '/course/2', '/course/3');
    for (const n of [1, 2, 3]) site[`/course/${n}`] = '';
    const scan = await runScan(scanOf('/course/', 2, 3), deps, never());
    expect([log.length, scan.incomplete]).toEqual([3, ['pages']]);
    expect(newScan(at('/course/'), scopeFor(at('/course/')), 99, 99_999)).toMatchObject({ depth: DEPTH.max, maxPages: PAGES.max });
    expect(newScan(at('/course/'), scopeFor(at('/course/')), -1, NaN)).toMatchObject({ depth: 0, maxPages: 1 });
  });

  it('never starts with a whole site unless the user said so', () => {
    expect(() => scanOf('/view?id=1')).toThrow();
    expect(() => scanOf('/course/', 2, 10, { path: '/other/' })).toThrow();
    expect(scanOf('/view?id=1', 2, 10, { wholeSite: true }).state).toBe('running');
    expect(scanOf('/view?id=1', 2, 10, { links: [`${ORIGIN}/a`] }).state).toBe('running');
  });

  it('only opens the chosen links of a page section', async () => {
    site = { '/start': links('/a', '/b'), '/a': links('/b', '/c') };
    await runScan(scanOf('/start', 2, 10, { links: [`${ORIGIN}/a`] }), deps, never());
    expect(log).toEqual(['/start', '/a']);
  });

  it('waits as long as the site asks, then longer, then pauses', async () => {
    let busy = 2;
    site['/course/'] = () => (busy-- > 0 ? new FetchError('too_many', 30_000) : '');
    expect((await runScan(scanOf(), deps, never())).state).toBe('done');
    expect(waits).toEqual([30_000, PAUSE_MS, 30_000, PAUSE_MS]);

    waits.length = 0;
    site['/course/'] = () => new FetchError('too_many');
    const scan = await runScan(scanOf(), deps, never());
    expect(scan).toMatchObject({ state: 'paused', problem: 'too_many', opened: 0 });
    expect(waits.filter((ms) => ms !== PAUSE_MS)).toEqual([5_000, 20_000, 60_000]);
  });

  it('pauses when the sign-in expired, and goes on with the same page', async () => {
    let signedIn = false;
    site = { '/course/': links('/course/a', '/course/b'), '/course/a': () => (signedIn ? '' : new FetchError('sign_in')), '/course/b': '' };
    let scan = await runScan(scanOf(), deps, never());
    expect(scan).toMatchObject({ state: 'sign_in', problem: 'sign_in', opened: 1 });
    signedIn = true;
    scan = await runScan(structuredClone(scan), deps, never());
    expect(scan).toMatchObject({ state: 'done', opened: 3 });
    expect(scan.problem).toBeUndefined();
    expect(pages).toEqual(['/course/', '/course/a', '/course/b']);
  });

  it('goes on after one page fails, and lists files behind page links', async () => {
    site = { '/course/': links('/course/gone', '/course/view?id=1'), '/course/view?id=1': '%PDF-1.7' };
    const scan = await runScan(scanOf(), deps, never());
    expect([failed, files]).toEqual([['/course/gone not_found'], ['/course/view?id=1']]);
    expect(scan).toMatchObject({ state: 'done', skipped: { failed: 1 } });
  });

  it('leaves out a page that takes too long, and pauses after three in a row', async () => {
    const slow = () => new FetchError('slow');
    site = { '/course/': links('/course/a', '/course/b', '/course/c'), '/course/a': slow, '/course/b': '', '/course/c': slow };
    expect(await runScan(scanOf(), deps, never())).toMatchObject({ state: 'done', opened: 4, skipped: { failed: 2 } });
    expect(failed).toEqual(['/course/a slow', '/course/c slow']);

    site['/course/b'] = slow;
    const scan = await runScan(scanOf(), deps, never());
    expect(scan).toMatchObject({ state: 'paused', problem: 'slow', opened: 3 });
    // The last one is opened again.
    expect(scan.queue.map((q) => new URL(q.url).pathname)).toEqual(['/course/c']);
  });

  it('loses no other page when one can’t be read', async () => {
    site = { '/course/': links('/course/a', '/course/b'), '/course/a': '', '/course/b': '' };
    const parse: Deps['parse'] = (got, whole) =>
      got.url.pathname === '/course/a' ? Promise.reject(new FetchError('slow')) : deps.parse(got, whole);
    const scan = await runScan(scanOf(), { ...deps, parse }, never());
    expect(log).toEqual(['/course/', '/course/a', '/course/b']);
    expect(scan).toMatchObject({ state: 'done', opened: 3, skipped: { failed: 1 } });
  });

  it('says until when the site asked to wait, and only then', async () => {
    let busy = 1;
    site['/course/'] = () => (busy-- > 0 ? new FetchError('too_many', 30_000) : '');
    const before = Date.now();
    const scan = await runScan(scanOf(), deps, never());
    const waited = saved.filter((s) => s.until !== undefined);
    expect(waited).toHaveLength(1);
    expect(waited[0]!.until).toBeGreaterThanOrEqual(before + 30_000);
    expect(scan.until).toBeUndefined();
    expect(restored(waited[0]!)).toMatchObject({ state: 'interrupted' });
    expect(restored(waited[0]!).until).toBeUndefined();

    busy = 1;
    const pause = new AbortController();
    const wait: Deps['wait'] = async () => {
      pause.abort('pause');
      throw new Error();
    };
    const paused = await runScan(scanOf(), { ...deps, wait }, pause.signal);
    expect([paused.state, paused.until]).toEqual(['paused', undefined]);
  });

  it('can be paused and stopped, and goes on where it was', async () => {
    site = { '/course/': links('/course/a', '/course/b'), '/course/a': '', '/course/b': '' };
    const pause = new AbortController();
    onGet = (path) => path === '/course/a' && pause.abort('pause');
    let scan = await runScan(scanOf(), deps, pause.signal);
    expect(scan.state).toBe('paused');
    onGet = () => {};
    scan = await runScan(scan, deps, never());
    expect(scan.state).toBe('done');
    // What was being opened is opened again, and kept only once.
    expect(log).toEqual(['/course/', '/course/a', '/course/a', '/course/b']);
    expect(pages).toEqual(['/course/', '/course/a', '/course/b']);

    const stop = new AbortController();
    stop.abort('stop');
    expect((await runScan(scanOf(), deps, stop.signal)).state).toBe('stopped');
  });

  it('can go on from any saved step, but not by itself', async () => {
    site = { '/course/': links('/course/a', '/course/b'), '/course/a': links('/course/c'), '/course/b': '', '/course/c': '' };
    await runScan(scanOf(), deps, never());
    const steps = [...saved];
    expect(steps.length).toBeGreaterThan(4);
    for (const step of steps.filter((s) => s.state === 'running')) {
      const back = restored(structuredClone(step));
      expect(back.state).toBe('interrupted');
      expect(await runScan(back, deps, never())).toMatchObject({ state: 'done', opened: 4 });
    }
    expect(restored(steps.at(-1)!).state).toBe('done');
  });
});

describe('Moodle (invented pages)', () => {
  const head = '<meta name="keywords" content="moodle, Bikes"><body id="page-course-view">';
  const start = '/course/view.php?id=2';

  it('is known by its pages, not by a word in them', () => {
    expect(moodle.matches(at(start), head)).toBe(true);
    expect(moodle.matches(at('/x'), '<p>We use moodle</p>')).toBe(false);
  });

  it.each(['', '/moodle'])('stays in one course, at "%s"', async (base) => {
    const p = (path: string) => base + path;
    const scope = moodle.scope!(at(p(start)))!;
    expect([scope.adapter, isTooWide(scope)]).toEqual(['moodle', false]);
    site = {
      // Not recognised as Moodle: its rules must hold all the same.
      [p(start)]: links(
        ...[
          '/course/view.php?id=9', '/course/section.php?id=5', '/mod/page/view.php?id=10', '/mod/resource/view.php?id=11',
          '/mod/folder/view.php?id=12', '/mod/assign/view.php?id=13', '/mod/quiz/view.php?id=14', '/mod/forum/view.php?id=15',
          '/mod/choice/view.php?id=16', '/mod/url/view.php?id=17', '/user/view.php?id=1', '/my/', '/calendar/view.php',
          '/login/logout.php?sesskey=x', '/about', '/pluginfile.php/1/a.pdf',
        ].map(p),
      ),
      [p('/course/section.php?id=5')]: links(p('/mod/page/view.php?id=20'), p('/course/section.php?id=6')),
      [p('/mod/page/view.php?id=10')]: links(p('/mod/page/view.php?id=99'), p('/course/view.php?id=9'), p('/pluginfile.php/2/b.pdf')),
      [p('/mod/page/view.php?id=20')]: '',
      [p('/mod/resource/view.php?id=11')]: '%PDF-1.7',
      [p('/mod/folder/view.php?id=12')]: links(p('/pluginfile.php/3/c.pdf')),
    };
    const scan = await runScan(newScan(at(p(start)), scope, 3, 100), deps, never());
    expect([...log].sort()).toEqual(
      [
        '/course/section.php?id=5', start, '/mod/folder/view.php?id=12', '/mod/page/view.php?id=10',
        '/mod/page/view.php?id=20', '/mod/resource/view.php?id=11',
      ].map(p).sort(),
    );
    expect([...files].sort()).toEqual(
      ['/mod/resource/view.php?id=11', '/pluginfile.php/1/a.pdf', '/pluginfile.php/2/b.pdf', '/pluginfile.php/3/c.pdf'].map(p).sort(),
    );
    expect([scan.state, scan.adapter]).toEqual(['done', 'moodle']);
  });

  it('makes no scope of its own for other pages', () => {
    expect(moodle.scope!(at('/course/view.php'))).toBeNull();
    expect(moodle.scope!(at('/mod/page/view.php?id=1'))).toBeNull();
    expect(inScope(at('/anything'), scopeFor(at('/mod/page/view.php?id=1')))).toBe(false);
  });
});
