// What was collected and waits to be chosen and sent.

import type { Code } from './protocol';

export type ItemKind = 'page' | 'file' | 'image' | 'screenshot';
export type Status = 'new' | 'sent' | 'changed' | 'unsupported' | 'failed';

/** Why an item failed: one of Prep's codes, or one of ours. */
export type Problem = Code | keyof typeof FETCH_MESSAGES;

export const FETCH_MESSAGES = {
  no_access: 'The extension has no access to this site.',
  sign_in: 'The site asks you to sign in. Sign in there, then try again.',
  not_found: 'The site doesn’t have this file any more.',
  forbidden_site: 'The site doesn’t let you open this.',
  too_many: 'The site asks for a pause. Try again later.',
  site_error: 'The site answered with an error.',
  offline: 'The site could not be reached.',
  slow: 'This took too long to open.',
  redirect: 'This link leads to another place, which the extension doesn’t open without your OK.',
  risky: 'This link might change something on the site, so it wasn’t opened.',
  web_page: 'This link is a web page, not a file. Open it and choose “This page”.',
  empty: 'There is nothing in it.',
  not_saved: 'The browser could not save this file. Look at its downloads list.',
  needs_browser: 'This page only shows its content in a tab. Open it there and choose “This page”.',
  lost: 'What was collected is gone. Collect it again.',
} as const;

export type Item = {
  id: string;
  kind: ItemKind;
  /** The page or section it was found in. */
  group: string;
  /** What it is called on the site. */
  title: string;
  /** What it will be called in Prep, with its ending; can be changed. */
  name: string;
  /** Its type for Prep, such as "pdf"; "" while unknown. */
  type: string;
  /** Where it is. Only for getting it: what is sent is cleaned (cleanUrl). */
  url: string;
  /** Bytes; null while unknown. */
  size: number | null;
  selected: boolean;
  status: Status;
  problem?: Problem;
  /** Its content is here already. Otherwise it is fetched when it is sent. */
  stored: boolean;
  /** How well it fits what the last scan looked for, from 0 to 1. */
  score?: number;
  /** The search that found it. */
  search?: string;
  /**
   * Found by a search, but not for Prep as it is: `found` was left out, and
   * of `used` there are passages in a document. Without it, it is in the list.
   */
  place?: 'found' | 'used' | undefined;
  /** The user took it out, so no later choice brings it back. */
  out?: boolean;
  /** A document that was made from pages. */
  made?: boolean;
  /** Of its transfer to Prep: the same after a break. */
  transfer: string;
  /** Its place in the list: see `placeOf`. */
  at: number;
};

const TYPES_BY_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'text/plain': 'txt',
  'text/markdown': 'md',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
};

const OTHER_FILES = /^(docx?|pptx?|xlsx?|od[tsp]|rtf|csv|zip|rar|7z|epub|mp[34]|m4[av]|mov|avi|webm|wav|gif|svg|webp|key|pages|numbers|ipynb|tex|json|xml)$/;

/** The ending of the last part of an address, in lower case. */
export function endingOf(url: URL): string {
  return /\.([a-z0-9]{1,8})$/i.exec(url.pathname)?.[1]?.toLowerCase() ?? '';
}

/** Whether an address looks like a file instead of a page. */
export function looksLikeFile(url: URL, types: string[]): boolean {
  const ending = endingOf(url);
  return types.includes(ending) || OTHER_FILES.test(ending);
}

/** The type of an answer: its own word for it, or the ending for a vague one. */
export function typeOf(contentType: string, name: string, types: string[]): string {
  const mime = contentType.split(';')[0]!.trim().toLowerCase();
  const ending = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  if (mime === 'text/html' || mime === 'application/xhtml+xml') return 'html';
  // Markdown is often sent as plain text.
  if (mime === 'text/plain' && ending === 'md') return 'md';
  return TYPES_BY_MIME[mime] ?? (types.includes(ending) ? ending : ending || 'unknown');
}

/** The name a server gives a download, without any folders. */
export function nameFromHeader(header: string | null): string {
  if (!header) return '';
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.trim()).split(/[\\/]/).pop()!;
    } catch {
      // The plain one, then.
    }
  }
  const plain = /filename\s*=\s*(?:"([^"]*)"|([^;]+))/i.exec(header);
  return (plain?.[1] ?? plain?.[2] ?? '').trim().split(/[\\/]/).pop()!;
}

/** A name that can be saved anywhere. Prep makes its own of it again. */
export function safeName(name: string, type: string): string {
  const clean = name
    // Control characters, and those that turn the reading direction round ("fdp.exe").
    .replace(/[\p{Cc}\p{Cf}\\/:*?"<>|]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[. ]+|[. ]+$/g, '');
  const ending = type ? `.${type}` : '';
  const stem = ending && clean.toLowerCase().endsWith(ending) ? clean.slice(0, -ending.length) : clean;
  const short = [...stem].slice(0, 100).join('').trim() || 'Untitled';
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(short) ? `_${short}${ending}` : `${short}${ending}`;
}

/** The name for an address, from its last part. */
export function nameFromUrl(url: URL): string {
  const last = url.pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

export function newItem(fields: Pick<Item, 'kind' | 'group' | 'title' | 'url'> & Partial<Item>): Item {
  const type = fields.type ?? '';
  return {
    id: crypto.randomUUID(),
    transfer: crypto.randomUUID(),
    size: null,
    selected: false,
    status: 'new',
    stored: false,
    at: Date.now(),
    ...fields,
    type,
    title: fields.title.slice(0, 300),
    name: safeName(fields.name ?? fields.title, type),
  };
}

/**
 * The place of the `index`th item found at `now`. Whole numbers: at the size
 * of a date, a number can't hold a ten-thousandth of a millisecond.
 */
export const placeOf = (now: number, index: number) => now * 1000 + index;

/** `unknown`: how many sizes aren't known yet, so the total is at least `size`. */
export function totals(items: Item[]): { count: number; size: number; unknown: number } {
  return {
    count: items.length,
    size: items.reduce((sum, i) => sum + (i.size ?? 0), 0),
    unknown: items.filter((i) => i.size === null).length,
  };
}
