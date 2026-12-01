// The website the user names. It only ever comes from what they typed, never
// from a page or from Claude.

import { webUrl } from './core/urls';

/** What was typed in the address field: "school.example/course" will do. */
export function readAddress(text: string): URL | null {
  const typed = text.trim();
  if (!typed || /\s/.test(typed)) return null;
  const url = webUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`);
  if (!url || url.username || url.password) return null;
  // A single word is no website, unless it says it is.
  return url.hostname.includes('.') || /^https?:\/\//i.test(typed) ? url : null;
}

/**
 * The first address in a message, the message with only its host left, as
 * Claude gets no address, and what is left without it. "www." or "https://"
 * has to be there, or every "notes.pdf" would be a website.
 */
export function addressIn(message: string): { url: URL | null; text: string; rest: string } {
  let url: URL | null = null;
  const replaced = (by: (found: URL) => string) =>
    message.replace(/\b(?:https?:\/\/|www\.)[^\s<>"']+/gi, (found) => {
      const address = found.replace(/[.,;:!?)\]}]+$/, '');
      const read = readAddress(address);
      if (!read) return found;
      url ??= read;
      return by(read) + found.slice(address.length);
    });
  const text = replaced((found) => found.host);
  const rest = replaced(() => '')
    .replace(/[\s.,;:!?–-]+/g, ' ')
    .trim();
  return { url, text, rest };
}

/** The same website: "www." or not, and from http to https, but never back. */
export function isSameSite(from: URL, to: URL): boolean {
  const host = (url: URL) => url.host.replace(/^www\./, '');
  return host(from) === host(to) && !(from.protocol === 'https:' && to.protocol === 'http:');
}
