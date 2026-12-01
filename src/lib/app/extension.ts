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

/** Browsers whose test file has arrived. */
export const working = (c: Connection) => c.pairings.filter((p) => p.testedAt !== null);

/**
 * Where the guide is, going only by what Prep can see. Whether the browser
 * has loaded the extension only shows once it connects.
 */
export type Stage = 'choose' | 'add' | 'connected';

export function stageOf(browser: Browser | null, ext: Extension, connection: Connection): Stage {
  if (browser === null || !ext[browser].installed || connection[browser] !== 'ours') return 'choose';
  return connection.helper && connection.listening && working(connection).length > 0 ? 'connected' : 'add';
}

/** The browser to go on with: the one chosen last, or else one that is set up. */
export function currentBrowser(kept: Browser | null, connection: Connection): Browser | null {
  return kept ?? (Object.keys(BROWSERS) as Browser[]).find((b) => connection[b] === 'ours') ?? null;
}

// Which browser was chosen, not a setting. Losing it only means choosing again.
const KEY = 'prep:extension-guide';

export function keptBrowser(): Browser | null {
  try {
    const { browser } = JSON.parse(localStorage.getItem(KEY) ?? '{}') as { browser?: Browser };
    return browser && browser in BROWSERS ? browser : null;
  } catch {
    return null;
  }
}

export function keepBrowser(browser: Browser | null) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ browser }));
  } catch {
    /* then it starts with choosing */
  }
}
