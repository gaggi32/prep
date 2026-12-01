// Getting a page or a file with the browser's own login. Each redirect is
// looked at before it is followed, and an answer is checked before it counts.

import { nameFromHeader, nameFromUrl, typeOf, type Problem } from './items';
import { isRisky, webUrl } from './urls';

export class FetchError extends Error {
  constructor(
    readonly problem: Problem,
    /** Milliseconds the site asks to wait. */
    readonly wait?: number,
    /** Where a redirect leads that wasn't followed. */
    readonly target?: URL,
  ) {
    super(problem);
  }
}

export type Deps = {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  /** Where the redirect of this request leads; null when it wasn't seen. */
  redirectOf: (url: string) => Promise<string | null>;
  /** Whether this site may be asked: only the one the user named. */
  hasAccess: (url: URL) => Promise<boolean>;
};

export type Limits = {
  types: string[];
  /** Bytes. */
  max: number;
  /** Whether a redirect may be followed there, after the checks made here. */
  allowed: (url: URL) => boolean;
  signal?: AbortSignal;
  /** Milliseconds without anything from the site. */
  quiet?: number;
};

export type Got = {
  /** Where it was in the end. */
  url: URL;
  name: string;
  type: string;
  data: Blob;
  etag: string;
  modified: string;
};

const MAX_REDIRECTS = 5;
/** The browser stops the whole worker when an answer takes 30 s. */
export const QUIET_MS = 25_000;
/** Longer is no pause but a no. */
const MAX_WAIT = 10 * 60_000;

/** "120", or a date. */
export function retryAfter(header: string | null, now = Date.now()): number | undefined {
  if (!header) return undefined;
  const ms = /^\d+$/.test(header.trim()) ? Number(header) * 1000 : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_WAIT) : undefined;
}

const SIGN_IN_PATH = /(^|[/._-])(login|signin|sign-in|log-in|sso|saml2?|oauth2?|cas|shibboleth|anmelden|authorize)([/._-]|$)/i;

export const isSignInUrl = (url: URL) => SIGN_IN_PATH.test(url.pathname);

/** A page to sign in on: only a form with a password field, not a mention of one. */
export function isSignInPage(html: string): boolean {
  return /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html);
}

/** Read at most `max` bytes, whatever the length in its header says. */
async function readLimited(response: Response, max: number, onData: () => void): Promise<Blob> {
  if (Number(response.headers.get('content-length') ?? 0) > max) {
    await response.body?.cancel().catch(() => {});
    throw new FetchError('too_large');
  }
  const reader = response.body?.getReader();
  if (!reader) return new Blob();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return new Blob(parts);
    onData();
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new FetchError('too_large');
    }
    parts.push(value as Uint8Array<ArrayBuffer>);
  }
}

export async function get(start: URL, deps: Deps, limits: Limits): Promise<Got> {
  let url = start;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    if (isRisky(url)) throw new FetchError('risky', undefined, url);
    if (!(await deps.hasAccess(url))) throw new FetchError('no_access', undefined, url);
    const slow = new AbortController();
    const signal = limits.signal ? AbortSignal.any([limits.signal, slow.signal]) : slow.signal;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Counts anew from here. */
    const heard = () => {
      clearTimeout(timer);
      timer = setTimeout(() => slow.abort(), limits.quiet ?? QUIET_MS);
    };
    const lost = () => new FetchError(limits.signal?.aborted ? 'cancelled' : slow.signal.aborted ? 'slow' : 'offline');
    let response: Response;
    heard();
    try {
      response = await deps.fetch(url.href, {
        method: 'GET',
        credentials: 'include',
        redirect: 'manual',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
        signal,
      });
    } catch (err) {
      // Prep's own downloads say what went wrong.
      throw err instanceof FetchError ? err : lost();
    } finally {
      clearTimeout(timer);
    }

    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
      const seen = await deps.redirectOf(url.href);
      const target = seen === null ? null : webUrl(seen, url.href);
      // Not seen, not followed.
      if (!target) throw new FetchError('redirect');
      if (isSignInUrl(target)) throw new FetchError('sign_in', undefined, target);
      if (isRisky(target)) throw new FetchError('risky', undefined, target);
      // Never from https to http.
      if (!limits.allowed(target) || (url.protocol === 'https:' && target.protocol === 'http:')) {
        throw new FetchError('redirect', undefined, target);
      }
      url = target;
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const wait = retryAfter(response.headers.get('retry-after'));
      switch (response.status) {
        case 401:
          throw new FetchError('sign_in');
        case 403:
          throw new FetchError('forbidden_site');
        case 404:
        case 410:
          throw new FetchError('not_found');
        case 429:
        case 503:
          throw new FetchError('too_many', wait);
        default:
          throw new FetchError('site_error');
      }
    }

    const name = nameFromHeader(response.headers.get('content-disposition')) || nameFromUrl(url);
    const type = typeOf(response.headers.get('content-type') ?? '', name, limits.types);
    if (type !== 'html' && !limits.types.includes(type)) {
      await response.body?.cancel().catch(() => {});
      throw new FetchError('unsupported_type');
    }
    let data: Blob;
    heard();
    try {
      data = await readLimited(response, limits.max, heard);
    } catch (err) {
      if (err instanceof FetchError) throw err;
      throw lost();
    } finally {
      clearTimeout(timer);
    }
    if (data.size === 0) throw new FetchError('empty');
    // Also when it says it is a file: the start says what it is.
    const start = (await data.slice(0, 1024).text()).trimStart().toLowerCase();
    const isPage = type === 'html' || (type !== 'md' && type !== 'txt' && /^(<!doctype html|<html)/.test(start));
    if (isPage && isSignInPage(await data.text())) throw new FetchError('sign_in');
    return {
      url,
      name,
      type: isPage ? 'html' : type,
      data,
      etag: response.headers.get('etag') ?? '',
      modified: response.headers.get('last-modified') ?? '',
    };
  }
  throw new FetchError('redirect');
}

/** The same for something that has to be a file. */
export async function getFile(url: URL, deps: Deps, limits: Limits): Promise<Got> {
  const got = await get(url, deps, limits);
  if (got.type === 'html') throw new FetchError('web_page');
  return got;
}
