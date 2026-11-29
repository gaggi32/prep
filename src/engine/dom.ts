// Small helpers for the exercise engine, which has no React: it also runs in
// the exported HTML.

import { renderText } from '@/lib/pack/markdown';

type Attrs = Record<string, string | boolean | null | undefined>;
type Child = Node | string | null | undefined | false;

/** An element. Attributes that are false, null or undefined are left out; strings become text. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value === true) el.setAttribute(name, '');
    else if (value) el.setAttribute(name, value);
  }
  for (const child of children) if (child) el.append(child);
  return el;
}

/** An element with a text of the pack, its inline Markdown rendered. */
export function rich<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs, text: string): HTMLElementTagNameMap[K] {
  const el = h(tag, attrs);
  el.innerHTML = renderText(text);
  return el;
}

let ids = 0;
/** For labels and radio groups: unique on the page. */
export const uid = () => `ex-${++ids}`;

/** `items` in an order that depends only on `seed`. */
export function shuffled<T>(items: T[], seed: string): T[] {
  // FNV-1a over the seed, then a small generator (mulberry32).
  let state = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) state = Math.imul(state ^ seed.charCodeAt(i), 0x01000193);
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const k = Math.floor(random() * (i + 1));
    [out[i], out[k]] = [out[k], out[i]];
  }
  return out;
}
