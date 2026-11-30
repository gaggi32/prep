// A pack's files, as its screen lists them.

import type { PackEntry } from './native';

/** What "Open" may start: OPENABLE in packs.rs, which checks it again. */
export const OPENABLE = ['pdf', 'png', 'jpg', 'jpeg', 'txt', 'md', 'json', 'docx', 'pptx'];

/** The extension in lower case, "" when there is none. */
function extension(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

export function isOpenable(path: string): boolean {
  return OPENABLE.includes(extension(path));
}

/** An exported web page: the only kind Prep opens in the browser (find_page in export.rs). */
export const isExportedPage = (path: string) => /^export\/[^/]+$/.test(path) && extension(path) === 'html';

export type PreviewKind = 'pdf' | 'image' | 'markdown' | 'json' | 'text';

const PREVIEWS: Record<string, PreviewKind> = {
  pdf: 'pdf',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  md: 'markdown',
  json: 'json',
  txt: 'text',
  // As its source: nothing of it runs here.
  html: 'text',
};

/** How the Files tab shows a file; null when it can't. */
export function previewOf(path: string): PreviewKind | null {
  return PREVIEWS[extension(path)] ?? null;
}

export const imageType = (path: string) => (extension(path) === 'png' ? 'image/png' : 'image/jpeg');

/** Longer texts (in bytes) would only make the window slow. */
export const MAX_TEXT = 2 * 1024 * 1024;

/** UTF-8 or UTF-16 text, or else what old Windows programs write. */
export function decodeText(data: ArrayBuffer): string {
  const [a, b] = new Uint8Array(data.slice(0, 2));
  if (a === 0xff && b === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (a === 0xfe && b === 0xff) return new TextDecoder('utf-16be').decode(data);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return new TextDecoder('windows-1252').decode(data);
  }
}

/** The folders of a pack, in the order they matter to the user. */
const GROUPS: [folder: string, title: string][] = [
  ['out', 'study guide and exercises'],
  ['files', 'your files'],
  ['export', 'exports'],
  ['sources', 'materials'],
  ['work', "Claude's notes"],
];

export type FileGroup = {
  title: string;
  /** `name` is the path without the group's folder. */
  files: (PackEntry & { name: string })[];
};

/** The file the Files tab shows: the one picked, or the first in its list. */
export function shownFile(files: PackEntry[], picked: string | null): PackEntry | undefined {
  return files.find((f) => f.path === picked) ?? groupFiles(files)[0]?.files[0];
}

/** The files by folder. Anything else in the pack comes last; groups without files are left out. */
export function groupFiles(files: PackEntry[]): FileGroup[] {
  const groups: FileGroup[] = [...GROUPS.map(([, title]) => ({ title, files: [] })), { title: 'other files', files: [] }];
  for (const f of files) {
    const at = GROUPS.findIndex(([folder]) => f.path.startsWith(`${folder}/`));
    if (at === -1) groups[GROUPS.length].files.push({ ...f, name: f.path });
    else groups[at].files.push({ ...f, name: f.path.slice(GROUPS[at][0].length + 1) });
  }
  return groups.filter((g) => g.files.length > 0);
}
