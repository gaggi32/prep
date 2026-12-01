// The browser's tabs (tabs.rs), for its own window.

import { invoke } from '@tauri-apps/api/core';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useState } from 'react';

export type Tab = {
  id: number;
  /** Where the pages of a search are shown. */
  search: boolean;
  /** Of the page that is there; empty when there is none. */
  url: string;
  /** What the page calls itself: only ever shown as text. */
  title: string;
  loading: boolean;
  /** Something was asked for, and there is no page yet. */
  starting: boolean;
  back: boolean;
  forward: boolean;
};
/**
 * `bar` and `width`: the room above and beside the page, which Rust lays out.
 * `open`: the window is there, or else it is leaving or hidden.
 */
export type Tabs = { tabs: Tab[]; active: number | null; panel: boolean; bar: number; width: number; open: boolean };

export const tabsState = () => invoke<Tabs>('tabs_state');
/** The window is drawn, so it can be shown. */
export const ready = () => invoke<void>('tabs_ready');
export const newTab = () => invoke<void>('tabs_new');
export const selectTab = (id: number) => invoke<void>('tabs_select', { id });
export const closeTab = (id: number) => invoke<void>('tabs_close', { id });
export const go = (address: string) => invoke<void>('tabs_go', { address });
export const move = (how: 'back' | 'forward' | 'reload') => invoke<void>('tabs_move', { how });
export const showPanel = (open: boolean) => invoke<void>('tabs_panel', { open });

export function useTabs(): Tabs | null {
  const [tabs, setTabs] = useState<Tabs | null>(null);
  useEffect(() => {
    let news = false;
    const off = getCurrentWebviewWindow().listen<Tabs>('tabs-changed', (e) => {
      news = true;
      setTabs(e.payload);
    });
    // Asked once listening; what came meanwhile is newer.
    void off
      .then(tabsState)
      .then((now) => !news && setTabs(now))
      .catch(() => {});
    return () => void off.then((f) => f()).catch(() => {});
  }, []);
  return tabs;
}

/** A download was refused. */
export function onDownload(cb: () => void): () => void {
  const off = getCurrentWebviewWindow().listen('tabs-download', cb);
  return () => void off.then((f) => f()).catch(() => {});
}

/** An address in parts, so that the website itself stands out. */
export function addressParts(address: string): { before: string; host: string; after: string } | null {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  return { before: `${url.protocol}//`, host: url.host, after: address.slice(url.origin.length) };
}
