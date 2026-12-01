// The files for the next new pack. Rust has the list and their paths; this
// keeps a copy for the screens, with what pdf.js finds in the PDFs. It lives
// as long as the window, so leaving New pack and coming back changes nothing.

import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { asApiError } from '@/lib/store/errors';

import { stageFromTree, stageImports, type TreeEntry } from './browser';
import {
  MAX_FILE_MB,
  pickFolders,
  pickMaterials,
  stageDropped,
  stagedMaterials,
  stagedPdf,
  stagePasted,
  unstageMaterial,
  type Material,
  type Staged,
} from './native';
import { pastedFiles, pastedName } from './paste';
import { LockedPdf, readPdf, type PdfInfo } from './pdf';

/** What pdf.js said: not yet, what it found, locked, or it could not read it. */
export type PdfState = 'reading' | 'locked' | 'unreadable' | PdfInfo;

export type MaterialsState = {
  files: Material[];
  /** By file id; only PDFs are in here. */
  pdfs: Record<number, PdfState>;
  /** Why files were not added the last time. */
  problems: string[];
  /** Files are being added. */
  adding: boolean;
  /** What is in the folders picked, or folders and ZIP files dropped, last. */
  tree: TreeEntry[];
};

let state: MaterialsState = { files: [], pdfs: {}, problems: [], adding: false, tree: [] };
const listeners = new Set<() => void>();

function set(changes: Partial<MaterialsState>) {
  state = { ...state, ...changes };
  for (const cb of listeners) cb();
}

export function useMaterials(): MaterialsState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

/** One after another: each PDF is in memory while it is read. */
let reading = Promise.resolve();

function setFiles(files: Material[]) {
  const pdfs: Record<number, PdfState> = {};
  for (const f of files.filter((f) => f.kind === 'pdf')) {
    pdfs[f.id] = state.pdfs[f.id] ?? 'reading';
    if (!(f.id in state.pdfs)) reading = reading.then(() => lookInto(f.id));
  }
  set({ files, pdfs });
}

async function lookInto(id: number) {
  // Removed while it waited.
  if (!(id in state.pdfs)) return;
  let found: PdfState;
  try {
    found = await readPdf(await stagedPdf(id));
  } catch (err) {
    found = err instanceof LockedPdf ? 'locked' : 'unreadable';
  }
  if (id in state.pdfs) set({ pdfs: { ...state.pdfs, [id]: found } });
}

async function add(how: () => Promise<Staged>) {
  set({ adding: true, problems: [] });
  try {
    const staged = await how();
    setFiles(staged.files);
    const { tree } = staged as Staged & { tree?: TreeEntry[] };
    set({ problems: staged.problems, ...(tree?.length ? { tree } : {}) });
  } catch (err) {
    set({ problems: [asApiError(err, 'Could not add the files.').message] });
  } finally {
    set({ adding: false });
  }
}

/** Opens the native dialog. */
export const pickFiles = () => add(pickMaterials);
/** The same for folders: then one chooses from what is in them. */
export const pickFolder = () => add(pickFolders);
/** Adds the files just dropped on the window. */
export const takeDropped = () => add(stageDropped);
/** Adds files chosen from dropped folders and ZIP files. */
export async function takeFromTree(ids: number[]) {
  let done = false;
  await add(async () => {
    const staged = await stageFromTree(ids);
    done = true;
    return staged;
  });
  // When it failed as a whole, the choice stays.
  if (done) closeTree();
}
export const closeTree = () => set({ tree: [] });
/** Adds these web imports. */
export const takeImports = (ids: string[]) => add(() => stageImports(ids));

async function stageAll(pasted: File[]): Promise<Staged> {
  const problems: string[] = [];
  const now = new Date();
  // One after another: each is in memory meanwhile.
  for (const file of pasted) {
    const name = pastedName(file.name, now);
    if (file.size > MAX_FILE_MB * 1024 * 1024) {
      problems.push(`${name} is too large (${MAX_FILE_MB} MB at most).`);
      continue;
    }
    const bytes = await file.arrayBuffer().catch(() => null);
    if (!bytes) {
      problems.push(`${name} can't be read. If it is a folder, add the files in it instead.`);
      continue;
    }
    try {
      problems.push(...(await stagePasted(name, new Uint8Array(bytes))).problems);
    } catch (err) {
      problems.push(`${name}: ${asApiError(err, 'could not be added.').message}`);
    }
  }
  return { files: await stagedMaterials(), problems };
}

/** For a screen that takes files pasted anywhere on it, while `active`. */
export function useFilePaste(active: boolean) {
  useEffect(() => {
    if (!active) return;
    function paste(e: ClipboardEvent) {
      const files = pastedFiles(e.clipboardData, e.target);
      if (files.length === 0) return;
      e.preventDefault();
      void add(() => stageAll(files));
    }
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [active]);
}

export async function removeFile(id: number) {
  try {
    setFiles(await unstageMaterial(id));
    set({ problems: [] });
  } catch (err) {
    set({ problems: [asApiError(err).message] });
  }
}

/** Read Rust's list again: after a reload of the page, and after a pack took its files. */
export async function refreshFiles() {
  setFiles(await stagedMaterials());
}

/**
 * For a screen that takes files dropped anywhere on the window: whether some
 * are over it now. `onDrop` runs once a drop has landed; it calls
 * `takeDropped`.
 */
export function useFileDrop(onDrop: () => void): boolean {
  const [over, setOver] = useState(false);
  const latest = useRef(onDrop);
  useEffect(() => {
    latest.current = onDrop;
  });
  useEffect(() => {
    // This window's only: a plain listen() also hears what Rust sends the other.
    const me = getCurrentWebviewWindow();
    const drag = me.listen<boolean>('materials-drag', (e) => setOver(e.payload));
    const drop = me.listen('materials-dropped', () => latest.current());
    return () => {
      void drag.then((off) => off());
      void drop.then((off) => off());
    };
  }, []);
  return over;
}
