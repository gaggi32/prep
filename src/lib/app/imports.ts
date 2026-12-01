// Web imports, and files in folders and ZIP files: the commands in
// imports_app.rs and lib.rs.

import { invoke, type InvokeArgs } from '@tauri-apps/api/core';

import { asApiError } from '@/lib/store/errors';

import type { Staged } from './native';

async function call<T>(cmd: string, args?: InvokeArgs): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw asApiError(err);
  }
}

/** A file from a website. The page knows its id, never its path. */
export type WebImport = {
  id: string;
  name: string;
  kind: string;
  size: number;
  sourceTitle: string;
  /** Without anything that could be a secret; "" when there is none. */
  sourceUrl: string;
  at: number;
};
/** `sources` is how many files a pack takes. */
export type WebImports = { items: WebImport[]; used: number; max: number; sources: number };
export const listImports = () => call<WebImports>('list_imports');
export const deleteImports = (ids: string[]) => call<void>('delete_imports', { ids });
/** A file in a dropped folder or ZIP. `problem` says why it can't be used. */
export type TreeEntry = { id: number; folder: string; name: string; size: number; problem: string | null };
export const stageFromTree = (ids: number[]) => call<Staged>('stage_from_tree', { ids });

export const stageImports = (ids: string[]) => call<Staged>('stage_imports', { ids });

/** How many more files would fit than are chosen; below 0 is too many. */
export function roomLeft(sources: number, staged: number, chosen: number): number {
  return sources - staged - chosen;
}

/** The site an import is from, for the list. */
export function siteOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}
