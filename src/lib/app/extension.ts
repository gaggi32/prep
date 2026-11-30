// Setting up the browser extension: the commands in extension_app.rs and
// browser_app.rs, and how far the guide is.

import { invoke, type InvokeArgs } from '@tauri-apps/api/core';

import { asApiError } from '@/lib/store/errors';

async function call<T>(cmd: string, args?: InvokeArgs): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw asApiError(err);
  }
}

/** BROWSERS in browser_setup.rs. */
export type Browser = 'chrome' | 'edge' | 'brave' | 'vivaldi' | 'opera' | 'chromium';
/** "other": another program has our name there, and it is left alone. */
export type Entry = 'missing' | 'ours' | 'other';

/** `untried`: it should work, but nobody has tried it. */
export const BROWSERS: Record<Browser, { name: string; page: string; untried?: boolean }> = {
  chrome: { name: 'Google Chrome', page: 'chrome://extensions' },
  edge: { name: 'Microsoft Edge', page: 'edge://extensions' },
  brave: { name: 'Brave', page: 'brave://extensions', untried: true },
  vivaldi: { name: 'Vivaldi', page: 'vivaldi://extensions', untried: true },
  opera: { name: 'Opera', page: 'opera://extensions', untried: true },
  chromium: { name: 'Chromium', page: 'chrome://extensions', untried: true },
};

export type Pairing = {
  id: string;
  extension: string;
  at: number;
  version: string | null;
  seenAt: number | null;
  /** When its test file arrived: only then it counts as connected. */
  testedAt: number | null;
};
export type Connection = Record<Browser, Entry> & { helper: boolean; listening: boolean; pairings: Pairing[] };

export type Installed = { version: string | null; previous: string | null; broken: boolean };
export type Extension = Record<Browser, { installed: boolean; managed: boolean }> & {
  folder: Installed;
  /** It can be downloaded. */
  available: boolean;
};
export type Offer = {
  /** There is no release at all. */
  unreleased: boolean;
  version: string | null;
  newer: boolean;
  notes: string;
  newPermissions: string[];
  updatePrep: boolean;
};

export const connectionStatus = () => call<Connection>('browser_status');
/** Also repairs it. */
export const connectBrowser = (browser: Browser) => call<void>('connect_browser', { browser });
export const removeBrowser = (browser: Browser) => call<void>('remove_browser', { browser });
export const disconnectBrowser = (id: string) => call<void>('disconnect_browser', { id });
export const extensionStatus = () => call<Extension>('extension_status');
export const checkExtension = () => call<Offer>('check_extension');
export const installExtension = (version: string) => call<Installed>('install_extension', { version });
export const restoreExtension = () => call<Installed>('restore_extension');
export const deleteExtension = () => call<void>('delete_extension');
export const showExtensionFolder = () => call<void>('show_extension_folder');
export const extensionDiagnostics = () => call<string>('extension_diagnostics');

export const STEPS = ['browser', 'install', 'connect', 'finish'] as const;
export type Step = (typeof STEPS)[number];

/** "said": only the user says so, and Prep can't check it. */
export type Progress = Record<Step, 'todo' | 'said' | 'done'>;

/** Browsers whose test file has arrived. */
export const working = (c: Connection) => c.pairings.filter((p) => p.testedAt !== null);

/** The steps that are done, going by what Prep can see, and nothing else. */
export function progress(browser: Browser | null, ext: Extension, connection: Connection, loaded: boolean): Progress {
  const found = browser !== null && ext[browser].installed;
  const connected =
    browser !== null && connection[browser] === 'ours' && connection.helper && connection.listening && working(connection).length > 0;
  return {
    browser: found ? 'done' : 'todo',
    // Whether the browser has loaded it only shows once it connects.
    // It can also be from somewhere else than Prep's folder, such as a store.
    install: connected ? 'done' : loaded && !ext.folder.broken ? 'said' : 'todo',
    connect: connected ? 'done' : 'todo',
    finish: connected ? 'done' : 'todo',
  };
}

/** Where the guide goes on: the first step that still needs something. */
export function nextStep(p: Progress): Step {
  return STEPS.find((s) => p[s] === 'todo') ?? 'finish';
}

// Where the guide was, not a setting. Losing it only means choosing again.
const KEY = 'prep:extension-guide';

export type Kept = { browser: Browser | null; loaded: boolean };

export function keptGuide(): Kept {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Kept>;
    return { browser: kept.browser && kept.browser in BROWSERS ? kept.browser : null, loaded: kept.loaded === true };
  } catch {
    return { browser: null, loaded: false };
  }
}

export function keepGuide(kept: Kept) {
  try {
    localStorage.setItem(KEY, JSON.stringify(kept));
  } catch {
    /* then it starts at its first step */
  }
}
