// Prep's part of getting pages (core/fetch.ts): Rust downloads, one address at
// a time and with the window's sign-in (site.rs). It follows no redirect.

import { invoke } from '@tauri-apps/api/core';

import { MAX_FILE_MB } from '@/lib/app/native';

import { isSameSite } from './address';
import type { Question } from './core/ask';
import { FetchError, isSignInPage, isSignInUrl, type Deps } from './core/fetch';
import type { Problem } from './core/items';
import { isCode, PrepError } from './core/protocol';
import { isRisky, webUrl } from './core/urls';

export const MAX_FILE = MAX_FILE_MB * 1024 * 1024;
/** Rust ends a download that stalls, so this is only for when it doesn't answer. */
export const QUIET = 6 * 60_000;

const prepError = (err: unknown) => new PrepError(isCode(err) ? err : 'internal');

/** `work`, unless `signal` ends it first. */
export function until<T>(work: Promise<T>, signal: AbortSignal | null | undefined, stopped: () => Error): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(stopped());
    if (signal.aborted) stop();
    else signal.addEventListener('abort', stop, { once: true });
    const end = () => signal.removeEventListener('abort', stop);
    work.then(
      (value) => (end(), resolve(value)),
      (err: unknown) => (end(), reject(err as Error)),
    );
  });
}

// ---- the website ------------------------------------------------------------------

let opened: URL | null = null;
/** Where the search starts, and where that leads on the same site. */
const starts = new Set<string>();
/** Where one signs in, by website: only known once its start led there. */
const signInHosts = new Map<string, string>();

/** From now on, only this website can be asked. */
export async function openSite(url: URL): Promise<void> {
  if (opened?.href === url.href) return;
  const browser = { agent: navigator.userAgent, languages: navigator.languages.join(',') };
  // Until it is certain, nothing counts as allowed.
  opened = null;
  starts.clear();
  try {
    await invoke('site_open', { address: url.href, browser });
  } catch (err) {
    throw prepError(err);
  }
  opened = url;
  starts.add(url.href);
}

/** Prep's browser: as it is, with the website to sign in, or with the search's pages. */
export const showBrowser = (what: 'open' | 'sign_in' | 'search') => invoke<void>('tabs_show', { what });

/**
 * Show a page of the search in the browser, if it is open. With `read`, what
 * is on it once its scripts have run; null when it can't be read. The search
 * goes on without it.
 */
export const followPage = (url: URL, read: boolean): Promise<string | null> =>
  invoke<string | null>('tabs_follow', { url: url.href, read }).catch(() => null);

export const forgetSites = () => invoke<void>('site_forget');

/** The answer of site_get: the length of the head, the head as JSON, the content. */
export function readAnswer(data: ArrayBuffer) {
  const end = 4 + new DataView(data).getUint32(0, true);
  const head: unknown = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, end - 4)));
  return { ...(head as { status: number; headers: Record<string, string> }), body: new Uint8Array(data, end) };
}

const PROBLEMS: Record<string, Problem> = { slow: 'slow', offline: 'offline', too_large: 'too_large', forbidden: 'no_access' };

/** Where the redirect of an address leads, until it is asked for. */
const redirects = new Map<string, string>();

async function fetchOne(url: string, signal?: AbortSignal | null): Promise<Response> {
  redirects.delete(url);
  let data: ArrayBuffer;
  try {
    const asked = invoke<ArrayBuffer>('site_get', { url, max: MAX_FILE });
    data = await until(asked, signal, () => new FetchError('cancelled'));
  } catch (err) {
    if (err instanceof FetchError) throw err;
    throw new FetchError((typeof err === 'string' && PROBLEMS[err]) || 'internal');
  }
  const { status, headers, body } = readAnswer(data);
  if (status >= 300 && status < 400 && headers.location) {
    const target = webUrl(headers.location, url);
    const from = new URL(url);
    if (target && starts.has(url)) {
      if (isSameSite(from, target)) starts.add(target.href);
      // To another website: most likely to sign in there. Not every sign-in
      // has an address that says so.
      else signInHosts.set(from.origin, target.host);
    }
    // Also later, when the sign-in has expired.
    if (target && target.host !== from.host && signInHosts.get(from.origin) === target.host) {
      throw new FetchError('sign_in', undefined, target);
    }
    redirects.set(url, headers.location);
  }
  // These have no content, and others are no answer.
  const isEmpty = [204, 205, 304].includes(status);
  return new Response(isEmpty ? null : body, { status: status >= 200 && status <= 599 ? status : 500, headers });
}

export const net: Deps = {
  fetch: (url, init) => fetchOne(url, init.signal),
  redirectOf: (url) => {
    const found = redirects.get(url) ?? null;
    redirects.delete(url);
    return Promise.resolve(found);
  },
  hasAccess: (url) => Promise.resolve(url.origin === opened?.origin),
};

const MAX_HOPS = 5;

/**
 * Where a search from this address really starts: "school.example" often
 * leads to "https://www.school.example/home/". It stays as typed when one has
 * to sign in first: that leads back there.
 */
export async function settle(typed: URL): Promise<URL> {
  let url = typed;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    if (isRisky(url)) throw new FetchError('risky');
    await openSite(url);
    let response: Response;
    try {
      response = await fetchOne(url.href);
    } catch (err) {
      if (err instanceof FetchError && err.problem === 'sign_in') break;
      throw err;
    }
    const to = redirects.get(url.href);
    redirects.delete(url.href);
    const target = to === undefined ? null : webUrl(to, url.href);
    if (!target) {
      const isPage = (response.headers.get('content-type') ?? '').includes('html');
      if (response.status === 401 || (isPage && isSignInPage(await response.text()))) break;
      return url;
    }
    if (isSignInUrl(target) || isRisky(target) || !isSameSite(url, target)) break;
    url = target;
  }
  await openSite(typed);
  return typed;
}

/** A pause that isn't slowed down while Prep's window is hidden. */
export const wait = (ms: number, signal: AbortSignal) =>
  until(invoke<void>('site_wait', { ms }), signal, () => new Error('halted'));

// ---- Claude and Web imports ---------------------------------------------------------

export async function askClaude(question: Question, signal: AbortSignal): Promise<unknown> {
  try {
    const id = await invoke<string>('site_ask', { question });
    const stop = () => void invoke('site_stop_ask', { id }).catch(() => {});
    signal.addEventListener('abort', stop, { once: true });
    // It was stopped while this one began.
    if (signal.aborted) stop();
    // Also when it was stopped: the next question has to wait until Claude has ended.
    return await invoke<unknown>('site_answer', { id }).finally(() => signal.removeEventListener('abort', stop));
  } catch (err) {
    throw prepError(err);
  }
}

export type Found = { name: string; kind: string; source: { title: string; url: string } };

/** As JSON that a header can hold: ASCII only. */
export const foundHeader = (found: Found) =>
  JSON.stringify(found).replace(/[^ -~]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Put something into Web imports. Its id there. */
export async function saveFound(found: Found, data: Blob): Promise<string> {
  const bytes = new Uint8Array(await data.arrayBuffer());
  try {
    return await invoke<string>('site_save', bytes, { headers: { 'x-found': foundHeader(found) } });
  } catch (err) {
    throw prepError(err);
  }
}
