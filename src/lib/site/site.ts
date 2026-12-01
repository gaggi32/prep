// Searching a website in Prep (docs/SITES.md): the extension's chat and
// search, with Prep's own downloads, Claude and Web imports. It goes on while
// another screen is shown, and is kept in IndexedDB. Only the main window may
// load this.

import { listen } from '@tauri-apps/api/event';
import { useSyncExternalStore } from 'react';

import { takeImports } from '@/lib/app/materials';

import { addressIn, readAddress } from './address';
import { canChoose } from './core/ask';
import { FetchError, getFile } from './core/fetch';
import {
  endingOf,
  FETCH_MESSAGES,
  looksLikeFile,
  nameFromUrl,
  newItem,
  safeName,
  type Item,
  type Problem,
} from './core/items';
import { MAX_HTML, parse } from './core/parse';
import { isCode, MESSAGES, PrepError } from './core/protocol';
import { Told } from './core/told';
import { cleanUrl, isRisky, webUrl } from './core/urls';
import type { ChatState, ScanState } from './messages';
import { askClaude, forgetSites, hideSite, MAX_FILE, net, openSite, QUIET, saveFound, settle, signIn, wait } from './net';
import { Chat } from './worker/chat';
import * as db from './worker/db';
import { Scans } from './worker/scan';

/** What Prep takes: TYPES in materials.rs. */
const TYPES = ['pdf', 'png', 'jpg', 'jpeg', 'txt', 'md', 'docx', 'pptx'];

/** Where the extension's words don't fit. */
const OWN_WORDS: Partial<Record<Problem, string>> = {
  no_access: 'This is on another website than the one that was searched.',
  sign_in: 'The website wants you to sign in first.',
  redirect: 'This link leads to another website, which wasn’t opened.',
  web_page: 'This link is a page, not a file.',
  needs_browser: 'This page only shows its content in a browser.',
  lost: 'This isn’t here any more. Search again.',
};

export function problemText(problem: Problem): string {
  return OWN_WORDS[problem] ?? (isCode(problem) ? MESSAGES[problem] : FETCH_MESSAGES[problem]);
}

/** Only our own texts: others could have an address or a page's words in them. */
export function errorText(err: unknown): string {
  if (err instanceof FetchError) return problemText(err.problem);
  return err instanceof Told || err instanceof PrepError ? err.message : MESSAGES.internal;
}

export type SiteState = {
  /** What is for the pack: the document and the files. */
  items: Item[];
  scan: ScanState | null;
  chat: ChatState;
  /** The address is being looked at, or things are being added. */
  busy: 'opening' | 'adding' | null;
};

let state: SiteState = {
  items: [],
  scan: null,
  chat: { said: [], asking: false, progress: null, canGoOn: false },
  busy: null,
};
const listeners = new Set<() => void>();

function set(changes: Partial<SiteState>) {
  state = { ...state, ...changes };
  for (const cb of listeners) cb();
}

export function useSite(): SiteState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

/** Not what was left out, or can't be used. */
const forPack = (items: Item[]) =>
  items.filter((i) => canChoose(i) && !i.place).sort((a, b) => Number(b.made ?? false) - Number(a.made ?? false));

let reads = 0;

async function refresh() {
  const mine = ++reads;
  const items = forPack(await db.listItems());
  // An older one would bring back what was just changed.
  if (mine === reads) set({ items, scan: scans.state(), chat: chat.state });
}
const changed = () => void refresh().catch(() => {});

function fromLink(url: URL, label: string, group: string): db.Found {
  const ending = endingOf(url);
  const type = TYPES.includes(ending) ? ending : '';
  const title = label || nameFromUrl(url) || url.hostname;
  const item = newItem({ kind: 'file', group, title, name: nameFromUrl(url) || title, url: url.href, type });
  if (isRisky(url, label)) return { item: { ...item, status: 'unsupported', problem: 'risky' } };
  if (!type && looksLikeFile(url, TYPES)) return { item: { ...item, status: 'unsupported', problem: 'unsupported_type' } };
  return { item };
}

const scans: Scans = new Scans({
  net,
  quiet: QUIET,
  async parse(got, whole) {
    const html = await got.data.text();
    if (html.length > MAX_HTML) throw new FetchError('too_large');
    return parse(html, got.url.href, whole);
  },
  wait,
  begin: () => () => {},
  noAccess: problemText('no_access'),
  types: () => TYPES,
  maxFile: () => MAX_FILE,
  changed,
  fromLink,
  done: (id) => chat.searchDone(id),
});

const chat: Chat = new Chat({
  claude: askClaude,
  failed: () => {},
  noPlace: 'Which website? Put its address in the field above, then ask again.',
  missed: () => scans.missed,
  covers: (start) => scans.covers(start),
  isSearching: () => scans.isRunning,
  search: (start, whole, find, before) => scans.start(start, whole, find, before),
  changed,
});

let starting: Promise<void> | null = null;

/** Read what is kept. A search that was cut off waits for the user. */
export function startSite(): Promise<void> {
  starting ??= (async () => {
    await Promise.all([scans.restore(), chat.restore()]);
    await listen('site-closed', () => {
      // They closed the window after they signed in.
      if (scans.state()?.state === 'sign_in') void resume().catch(() => {});
    });
    await refresh();
  })().catch((err: unknown) => {
    starting = null;
    throw err;
  });
  return starting;
}

async function during<T>(busy: NonNullable<SiteState['busy']>, work: () => Promise<T>): Promise<T> {
  if (state.busy) throw new Told('Wait a moment.');
  set({ busy });
  try {
    return await work();
  } finally {
    set({ busy: null });
  }
}

/** What was typed, and where that really starts. */
let place: { typed: string; start: URL } | null = null;

/**
 * Say something. An address in it counts before the one in the field.
 * `address` is for the field. `isOnlyAddress`: nothing was asked yet.
 */
export async function say(message: string, field: string): Promise<{ address: string; isOnlyAddress: boolean }> {
  await startSite();
  if (state.busy || state.chat.asking) throw new Told('Wait a moment, or stop it first.');
  const said = addressIn(message);
  const typed = said.url ?? readAddress(field);
  if (!typed && field.trim()) {
    throw new Told('That isn’t a website’s address. It should look like school.example/course.');
  }
  const address = said.url?.href ?? field;
  if (said.url && !said.rest) return { address, isOnlyAddress: true };
  // While it searches, what is said is about that, and only that website is open.
  if (scans.isRunning) {
    await chat.ask(said.text, null);
    return { address, isOnlyAddress: false };
  }
  if (typed && place?.typed !== typed.href) {
    await during('opening', async () => {
      place = { typed: typed.href, start: await settle(typed) };
    });
  }
  const start = typed && place?.typed === typed.href ? place.start : null;
  if (start) await openSite(start);
  await chat.ask(said.text, start && scans.place(start.href));
  return { address, isOnlyAddress: false };
}

/** Open the website of the search: meanwhile, it may have been another. */
async function openSearched() {
  const start = webUrl(scans.state()?.start ?? '');
  if (!start) return;
  await openSite(place?.start.origin === start.origin ? place.start : start);
}

export async function resume() {
  if (scans.isRunning || state.busy) return;
  await hideSite().catch(() => {});
  await openSearched();
  await scans.resume();
}

export async function showSignIn() {
  await openSearched();
  await signIn();
}

export const pause = () => scans.halt('pause');
export const endSearch = () => scans.stop();
export const stopAsking = () => chat.stop();
export const goOn = () => chat.goOn();

export async function select(id: string, selected: boolean) {
  await db.changeItems([id], { selected });
  await refresh();
}

/** Out of the result, also after another wish. */
export async function remove(id: string) {
  const item = await db.getItem(id);
  if (item?.search) await db.changeItems([id], { place: 'found', out: true, selected: false });
  else await db.removeItems([id]);
  await refresh();
}

export async function textOf(id: string): Promise<string> {
  const data = await db.getBlob(id);
  if (!data) throw new FetchError('lost');
  return data.text();
}

/** A new chat. The sign-ins stay. */
export async function clear() {
  if (state.busy) throw new Told('Wait a moment.');
  if (scans.isRunning) throw new Told('Pause or end the search first.');
  await scans.clear();
  await chat.clear();
  await db.removeItems((await db.listItems()).map((i) => i.id));
  place = null;
  await refresh();
}

/** Sign out of all websites: all that the window has kept is deleted. */
export async function signOut() {
  if (state.busy || scans.isRunning) throw new Told('Pause or end the search first.');
  place = null;
  await forgetSites();
}

async function contentOf(item: Item): Promise<{ item: Item; data: Blob }> {
  const kept = item.stored ? await db.getBlob(item.id) : undefined;
  if (kept) return { item, data: kept };
  const url = item.kind === 'page' ? null : webUrl(item.url);
  if (!url) throw new FetchError('lost');
  // Found by an earlier search, of another website.
  if (!(await net.hasAccess(url))) await openSite(new URL('/', url));
  const got = await getFile(url, net, {
    types: item.kind === 'image' ? ['png', 'jpg', 'jpeg'] : TYPES,
    max: MAX_FILE,
    allowed: (to) => to.origin === url.origin,
    quiet: QUIET,
  });
  // A picture's description says more than its file's name.
  const name = safeName(item.kind === 'image' ? item.name.replace(/\.[a-z0-9]{1,5}$/i, '') : got.name, got.type);
  const changes = { name, type: got.type, size: got.data.size, stored: true };
  await db.changeItems([item.id], changes, got.data);
  return { item: { ...item, ...changes }, data: got.data };
}

/** Add what is chosen to New pack, through Web imports. */
export async function addChosen(): Promise<{ added: number; failed: number }> {
  if (scans.isRunning || state.chat.asking) throw new Told('Wait until the search is over.');
  return during('adding', async () => {
    const chosen = forPack(await db.listItems()).filter((i) => i.selected);
    const ids: string[] = [];
    for (const one of chosen) {
      try {
        const { item, data } = await contentOf(one);
        const source = { title: item.title, url: cleanUrl(item.url) };
        ids.push(await saveFound({ name: item.name, kind: item.type, source }, data));
        await db.changeItems([one.id], { status: 'new' });
      } catch (err) {
        const problem: Problem = err instanceof FetchError ? err.problem : err instanceof PrepError ? err.code : 'internal';
        await db.changeItems([one.id], { status: 'failed', problem });
      }
      await refresh();
    }
    // Two can be the same file.
    if (ids.length > 0) await takeImports([...new Set(ids)]);
    return { added: ids.length, failed: chosen.length - ids.length };
  });
}
