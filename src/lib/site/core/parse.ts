// Reads pages a search downloaded (needs DOMParser). What it makes is inert: no
// script runs, nothing loads, and it is never put on a page.

import { mainPart, toMarkdown } from './markdown';
import type { Link, PageContent } from './scan';
import { webUrl } from './urls';

export const MAX_HTML = 20 * 1024 * 1024;
const line = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);

/** Smaller is an icon, going by what the page says. */
const MIN_IMAGE = 64;

/** The link or media of an element; null when it has none. */
function found(el: Element, base: string, section: string): Link | null {
  const text = (name: string) => el.getAttribute(name) ?? '';
  if (el.localName === 'a') {
    const url = webUrl(text('href'), base);
    return url && { url: url.href, label: line(el.textContent) || line(text('title')), section };
  }
  const source = el.localName === 'object' ? text('data') : text('src') || (el.localName === 'img' ? text('data-src') : '');
  const url = source ? webUrl(source, base) : null;
  if (!url) return null;
  if (el.localName !== 'img') return { url: url.href, label: line(text('title')), section, media: 'other' };
  const sizes = [text('width'), text('height')].map((n) => Number.parseInt(n, 10));
  if (sizes.some((n) => n < MIN_IMAGE) || /\.(svg|gif|ico)$/i.test(url.pathname)) return null;
  return { url: url.href, label: line(text('alt')) || line(text('title')), section, media: 'image' };
}

export function parse(html: string, address: string, whole: boolean): PageContent {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  // A page can say its links start elsewhere. Each is checked later anyway.
  const base = webUrl(doc.querySelector('base[href]')?.getAttribute('href') ?? '', address)?.href ?? address;
  const main = mainPart(doc);
  const text = toMarkdown(main, base);
  const links: Link[] = [];
  const read = (root: Element, skip: Element | null) => {
    let section = '';
    for (const el of root.querySelectorAll('h1,h2,h3,h4,a[href],img,video,audio,source,iframe,embed,object')) {
      if (skip?.contains(el)) continue;
      if (/^h\d$/.test(el.localName)) section = line(el.textContent) || section;
      else {
        const link = found(el, base, section);
        if (link) links.push(link);
      }
    }
  };
  // The content first. A whole site is only reached through its menus too.
  read(main, null);
  if (whole && main !== doc.body) read(doc.body, main);
  return {
    title: line(doc.title) || new URL(address).hostname,
    text,
    links,
    needsBrowser: text.length < 200 && links.filter((l) => !l.media).length < 3 && doc.querySelector('script[src]') !== null,
  };
}
