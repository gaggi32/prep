// The course scan: which pages it opens, how fast, and when it stops. One
// request at a time. All of its state is plain data, saved after every step,
// so it can go on after the browser stopped the service worker.

import { FetchError, isSignInUrl, type Got } from './fetch';
import { score, wanted } from './find';
import type { Problem } from './items';
import { inScope, isRisky, isTooWide, pageKey, webUrl, type Scope } from './urls';

export const DEPTH = { normal: 2, max: 5 };
export const PAGES = { normal: 100, max: 500 };
/** Files found; more is no course. */
export const MAX_FILES = 2000;
/** Links of one page that are looked at. */
const MAX_LINKS = 2000;
/** Between two requests. */
export const PAUSE_MS = 1000;
/** Without Retry-After: longer each time. */
const BACK_OFF_MS = [5_000, 20_000, 60_000];
/** So many pages in a row that take too long are about the whole site. */
const MAX_SLOW = 3;

/** `media`: shown in the page, not linked. Other than pictures, it only counts if it is a file. */
export type Link = { url: string; label: string; section: string; media?: 'image' | 'other' };

/** A page that was read. */
export type PageContent = {
  title: string;
  text: string;
  links: Link[];
  /** It has next to nothing without its scripts. */
  needsBrowser: boolean;
};

/** What a site's kind knows. The generic one knows nothing special. */
export type Adapter = {
  id: string;
  matches: (url: URL, html: string) => boolean;
  /**
   * Its own reading of a link on the page `from`, in a scan begun at `start`.
   * "if-file" is never opened as a page; null leaves it to the general rules.
   * `whole`: the user chose the whole site.
   */
  classify: (url: URL, from: URL, start: URL, whole: boolean) => 'page' | 'file' | 'if-file' | 'skip' | null;
  /** A scope that fits better than the folder of the start page. */
  scope?: (start: URL) => Scope | null;
};

export type Reason = 'depth' | 'pages' | 'files' | 'links';

export type Scan = {
  id: string;
  start: string;
  scope: Scope;
  depth: number;
  maxPages: number;
  adapter: string;
  state: 'running' | 'paused' | 'interrupted' | 'sign_in' | 'stopped' | 'done';
  /** Why it is paused, for the panel. */
  problem?: Problem;
  /** The site asked for a pause until then, for the panel. */
  until?: number;
  /** What the user looks for: what fits it is opened first. Scans saved before 0.1 have none. */
  find?: string;
  /** Also pictures and other media in the pages. */
  media?: boolean;
  queue: { url: string; depth: number; tries: number; score?: number }[];
  /** pageKey of every address that was queued, so none is opened twice. */
  seen: string[];
  opened: number;
  files: number;
  skipped: { risky: number; outside: number; failed: number; needsBrowser: number };
  /** What was left out because of a limit: the results are incomplete. */
  incomplete: Reason[];
};

export type Deps = {
  get: (url: URL, scan: Scan) => Promise<Got>;
  /** `whole`: all links, also those of the menus. */
  parse: (got: Got, whole: boolean) => Promise<PageContent>;
  adapters: Adapter[];
  looksLikeFile: (url: URL) => boolean;
  onPage: (got: Got, page: PageContent) => Promise<void>;
  onFile: (url: URL, link: Link, page: string) => Promise<void>;
  /** What a link to a page turned out to be. */
  onFoundFile: (got: Got) => Promise<void>;
  onFailed: (url: URL, problem: Problem) => Promise<void>;
  /** Kept before the next request. */
  save: (scan: Scan) => Promise<void>;
  /** Rejects when `signal` ends it. */
  wait: (ms: number, signal: AbortSignal) => Promise<void>;
};

const limited = (n: number, max: number) => Math.min(Math.max(Math.trunc(n) || 0, 0), max);

/** The start page doesn't have to be one of the chosen links. */
function withoutLists(scope: Scope): Scope {
  const { links, ...rest } = scope;
  return { ...rest, exclude: [], ...(links ? { wholeSite: true } : {}) };
}

/** A new scan, within the hard limits. */
export function newScan(start: URL, scope: Scope, depth: number, maxPages: number, find = '', media = false): Scan {
  if (isTooWide(scope) || !inScope(start, withoutLists(scope))) {
    throw new Error('the scope is too wide, or the start is not in it');
  }
  return {
    id: crypto.randomUUID(),
    start: start.href,
    scope,
    depth: limited(depth, DEPTH.max),
    maxPages: Math.max(1, limited(maxPages, PAGES.max)),
    adapter: scope.adapter ?? '',
    state: 'running',
    find: find.slice(0, 500),
    media,
    queue: [{ url: start.href, depth: 0, tries: 0 }],
    seen: [pageKey(start)],
    opened: 0,
    files: 0,
    skipped: { risky: 0, outside: 0, failed: 0, needsBrowser: 0 },
    incomplete: [],
  };
}

/** After the worker was stopped: nothing goes on by itself. */
export function restored({ until: _, ...scan }: Scan): Scan {
  return scan.state === 'running' ? { ...scan, state: 'interrupted' } : scan;
}

function note(scan: Scan, reason: Reason) {
  if (!scan.incomplete.includes(reason)) scan.incomplete.push(reason);
}

async function take(
  link: Link,
  from: URL,
  depth: number,
  title: string,
  scan: Scan,
  adapter: Adapter | undefined,
  deps: Deps,
) {
  const url = webUrl(link.url);
  if (!url) return;
  const key = pageKey(url);
  if (scan.seen.includes(key)) {
    // What fits best comes first, so the first way to a page may not be the shortest.
    const waiting = scan.queue.find((q) => q.depth > depth && pageKey(new URL(q.url)) === key);
    if (waiting) waiting.depth = depth;
    return;
  }
  if (link.media && !scan.media) return;
  // First, and whatever the adapter says.
  if (isRisky(url, link.label) || isSignInUrl(url)) {
    scan.seen.push(key);
    scan.skipped.risky++;
    return;
  }
  const said = url.origin === scan.scope.origin ? (adapter?.classify(url, from, new URL(scan.start), scan.scope.wholeSite === true) ?? null) : null;
  const isFile = deps.looksLikeFile(url);
  // Media is never opened as a page: it could be anything embedded.
  const kind = link.media
    ? link.media === 'image' || isFile
      ? 'file'
      : 'skip'
    : said === 'if-file'
      ? isFile
        ? 'file'
        : 'skip'
      : (said ?? (isFile ? 'file' : 'page'));
  if (kind === 'skip') {
    // Another page may link to it in a way that counts.
    return;
  }
  if (kind === 'file') {
    // Files are often beside the course's folder. They are only listed, and
    // downloaded when the user sends them. Only from the same site.
    scan.seen.push(key);
    if (url.origin !== scan.scope.origin) scan.skipped.outside++;
    else if (scan.files >= MAX_FILES) note(scan, 'files');
    else {
      scan.files++;
      await deps.onFile(url, link, title);
    }
    return;
  }
  if (!inScope(url, scan.scope)) {
    scan.seen.push(key);
    scan.skipped.outside++;
    return;
  }
  // Not seen then: another way there may be shorter.
  if (depth > scan.depth) return note(scan, 'depth');
  // Those already waiting will use up the pages.
  if (scan.opened + scan.queue.length >= scan.maxPages) return note(scan, 'pages');
  scan.seen.push(key);
  const fits = score(wanted(scan.find ?? ''), [link.label, link.section, title, decodedPath(url)]);
  scan.queue.push({ url: url.href, depth, tries: 0, score: fits });
}

function decodedPath(url: URL): string {
  try {
    return decodeURIComponent(url.pathname);
  } catch {
    return url.pathname;
  }
}

/**
 * Run until it is done, or something stops it. `signal` pauses it ("pause")
 * or ends it ("stop"). What was being opened then is opened again later.
 */
export async function runScan(scan: Scan, deps: Deps, signal: AbortSignal): Promise<Scan> {
  const halt = () => {
    scan.state = signal.reason === 'stop' ? 'stopped' : 'paused';
    delete scan.until;
    return scan;
  };
  scan.state = 'running';
  delete scan.problem;
  delete scan.until;
  await deps.save(scan);
  let first = true;
  let slow = 0;
  while (scan.queue.length > 0) {
    if (signal.aborted) break;
    try {
      if (!first) await deps.wait(PAUSE_MS, signal);
    } catch {
      break;
    }
    first = false;
    const next = scan.queue[0]!;
    const url = new URL(next.url);
    try {
      const got = await deps.get(url, scan);
      if (signal.aborted) break;
      slow = 0;
      // Where it was redirected to can be known already.
      const key = pageKey(got.url);
      const known = key !== pageKey(url) && scan.seen.includes(key);
      if (!scan.seen.includes(key)) scan.seen.push(key);
      scan.queue.shift();
      scan.opened++;
      if (got.type !== 'html') {
        scan.files++;
        await deps.onFoundFile(got);
      } else if (!known) {
        const page = await deps.parse(got, scan.scope.wholeSite === true);
        const html = scan.adapter ? '' : await got.data.text();
        if (!scan.adapter) scan.adapter = deps.adapters.find((a) => a.matches(got.url, html))?.id ?? 'generic';
        const adapter = deps.adapters.find((a) => a.id === scan.adapter);
        if (page.needsBrowser) scan.skipped.needsBrowser++;
        await deps.onPage(got, page);
        if (page.links.length > MAX_LINKS) note(scan, 'links');
        for (const link of page.links.slice(0, MAX_LINKS)) {
          await take(link, got.url, next.depth + 1, page.title, scan, adapter, deps);
        }
        // The same score keeps the order they were found in.
        if (scan.find) scan.queue.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
      }
    } catch (err) {
      const problem: Problem = err instanceof FetchError ? err.problem : 'internal';
      if (signal.aborted) break;
      // These are about the whole site. The page stays in the queue.
      if (problem === 'sign_in' || problem === 'no_access' || problem === 'offline') {
        scan.state = problem === 'sign_in' ? 'sign_in' : 'paused';
        scan.problem = problem;
        await deps.save(scan);
        return scan;
      }
      if (problem === 'too_many') {
        const pause = BACK_OFF_MS[next.tries++];
        if (pause === undefined) {
          next.tries = 0;
          scan.state = 'paused';
          scan.problem = problem;
          await deps.save(scan);
          return scan;
        }
        // Never sooner than the site asks for.
        const ms = Math.max(pause, (err as FetchError).wait ?? 0);
        scan.until = Date.now() + ms;
        await deps.save(scan);
        try {
          await deps.wait(ms, signal);
        } catch {
          break;
        }
        delete scan.until;
        await deps.save(scan);
        continue;
      }
      // Once it was got, it is no longer in the queue: the first is another page.
      if (scan.queue[0] === next) {
        slow = problem === 'slow' ? slow + 1 : 0;
        if (slow >= MAX_SLOW) {
          scan.state = 'paused';
          scan.problem = problem;
          await deps.save(scan);
          return scan;
        }
        scan.queue.shift();
        scan.opened++;
      }
      scan.skipped.failed++;
      await deps.onFailed(url, problem);
    }
    await deps.save(scan);
  }
  if (signal.aborted) halt();
  else scan.state = 'done';
  await deps.save(scan);
  return scan;
}
