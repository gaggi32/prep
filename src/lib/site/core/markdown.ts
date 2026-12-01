// A page's content as Markdown. It only reads the DOM, so it works on the page
// itself (as a content script) and on one parsed without running anything.
// The result is text: Prep never makes HTML of it without escaping.

import { webUrl } from './urls';

/** Never content, or only for a program. */
const SKIP = new Set([
  'script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed', 'svg', 'canvas', 'form', 'button', 'input',
  'select', 'textarea', 'dialog', 'nav', 'audio', 'video', 'head', 'link', 'meta',
]);
/** Around the content, not part of it. */
const AROUND = '[role="navigation"],[role="banner"],[role="contentinfo"],[role="search"],[role="dialog"],[aria-hidden="true"],[hidden]';
const BLOCKS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'details', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'header', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'li', 'main', 'ol', 'p', 'pre', 'section', 'summary',
  'table', 'ul',
]);
/** Deeper is a page made to break this. */
const MAX_DEPTH = 200;

type Context = { base: string; depth: number; skipAround: boolean };

const tag = (el: Element) => el.localName.toLowerCase();

function isSkipped(el: Element, ctx: Context): boolean {
  if (isFormula(el)) return false;
  if (SKIP.has(tag(el))) return true;
  if (ctx.skipAround && (el.matches(AROUND) || ((tag(el) === 'footer' || tag(el) === 'header') && !el.closest('article,main')))) {
    return true;
  }
  return /(^|;)\s*(display\s*:\s*none|visibility\s*:\s*hidden)/i.test(el.getAttribute('style') ?? '');
}

/** So that a page's text stays text, and doesn't become formatting. */
function escape(text: string): string {
  return text.replace(/[\\`*_[\]<>|$]/g, '\\$&').replace(/^(\s*)([#+-]|\d+[.)])(?=\s)/, '$1\\$2');
}

function isFormula(el: Element): boolean {
  return (
    tag(el) === 'math' ||
    el.classList.contains('katex') ||
    tag(el) === 'mjx-container' ||
    (tag(el) === 'script' && /^math\/tex/i.test(el.getAttribute('type') ?? ''))
  );
}

/** The formula's own TeX when the page has it, else its text in the order it is read. */
function formula(el: Element): string {
  const isBlock =
    el.getAttribute('display') === 'block' ||
    el.getAttribute('display') === 'true' ||
    /mode=display/i.test(el.getAttribute('type') ?? '') ||
    el.closest('.katex-display') !== null;
  const tex =
    tag(el) === 'script'
      ? el.textContent
      : (el.querySelector('annotation[encoding="application/x-tex"]')?.textContent ?? el.getAttribute('alttext'));
  if (!tex?.trim()) {
    const text = (el.querySelector('math') ?? el).textContent?.replace(/\s+/g, ' ').trim();
    return text ? escape(text) : '';
  }
  // A "$" would end it early.
  const safe = tex.trim().replace(/(?<!\\)\$/g, '\\$').replace(/\n\s*\n/g, '\n');
  return isBlock ? `\n\n$$\n${safe}\n$$\n\n` : `$${safe.replace(/\s+/g, ' ')}$`;
}

/** Longer than any run of backticks in the text. */
function fence(text: string, least: number): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(least, longest + 1));
}

function link(url: string | null, base: string): string | null {
  const found = url === null ? null : webUrl(url, base);
  return found ? found.href.replace(/[()<>\s\\]/g, (c) => encodeURIComponent(c).replace('(', '%28').replace(')', '%29')) : null;
}

function wrap(text: string, mark: string): string {
  const inner = text.trim();
  if (!inner) return text;
  // Spaces go outside: "** a**" isn't bold.
  return `${/^\s/.test(text) ? ' ' : ''}${mark}${inner}${mark}${/\s$/.test(text) ? ' ' : ''}`;
}

function inline(node: Node, ctx: Context): string {
  if (node.nodeType === 3) return escape((node.nodeValue ?? '').replace(/\s+/g, ' '));
  if (node.nodeType !== 1 || ctx.depth > MAX_DEPTH) return '';
  const el = node as Element;
  if (isSkipped(el, ctx)) return '';
  if (isFormula(el)) return formula(el);
  const inner = () => [...el.childNodes].map((n) => inline(n, { ...ctx, depth: ctx.depth + 1 })).join('');
  switch (tag(el)) {
    case 'br':
      return '  \n';
    case 'strong':
    case 'b':
      return wrap(inner(), '**');
    case 'em':
    case 'i':
      return wrap(inner(), '*');
    case 'del':
    case 's':
      return wrap(inner(), '~~');
    case 'sub':
    case 'sup': {
      // "m2" instead of "m²" would be another thing.
      const text = inner().trim();
      return text ? `${tag(el) === 'sub' ? '_' : '^'}${text.length > 1 ? `{${text}}` : text}` : '';
    }
    case 'code':
    case 'kbd':
    case 'samp': {
      const text = (el.textContent ?? '').replace(/\s+/g, ' ');
      if (!text.trim()) return '';
      const marks = fence(text, 1);
      return marks.length > 1 ? `${marks} ${text} ${marks}` : `${marks}${text}${marks}`;
    }
    case 'a': {
      const text = inner();
      const href = link(el.getAttribute('href'), ctx.base);
      return href && text.trim() ? `[${text.trim().replace(/\s*\n\s*/g, ' ')}](${href})` : text;
    }
    case 'img': {
      const alt = (el.getAttribute('alt') ?? '').replace(/\s+/g, ' ').trim();
      return alt ? `[Picture: ${escape(alt)}]` : '';
    }
    default:
      // A block in inline content, such as a <div> in a <span>.
      return BLOCKS.has(tag(el)) ? ` ${inner()} ` : inner();
  }
}

const indent = (text: string, by: string) => text.replace(/\n(?=[^\n])/g, `\n${by}`);

function list(el: Element, ctx: Context): string {
  const ordered = tag(el) === 'ol';
  const start = Number.parseInt(el.getAttribute('start') ?? '1', 10);
  let n = Number.isFinite(start) ? start : 1;
  const items: string[] = [];
  for (const child of el.children) {
    if (isSkipped(child, ctx)) continue;
    const text = blocks(child, { ...ctx, depth: ctx.depth + 1 }).replace(/\n\n(?=\s*([-*]|\d+\.)\s)/g, '\n');
    // A list right in a list, without an item, belongs to the item before it.
    if (tag(child) === 'ul' || tag(child) === 'ol') {
      const nested = list(child, { ...ctx, depth: ctx.depth + 1 });
      if (items.length && nested) items[items.length - 1] += `\n   ${indent(nested, '   ')}`;
      else if (nested) items.push(nested);
      continue;
    }
    if (!text) continue;
    const mark = ordered ? `${n++}. ` : '- ';
    items.push(mark + indent(text, ' '.repeat(mark.length)));
  }
  return items.join('\n');
}

function span(el: Element, name: string): number {
  const n = Number.parseInt(el.getAttribute(name) ?? '1', 10);
  return n >= 1 && n <= 50 ? n : 1;
}

/** Cells over several rows or columns are repeated: Markdown has none, and an empty cell would lose its meaning. */
function table(el: Element, ctx: Context): string {
  const rows = [...el.querySelectorAll('tr')].filter((r) => r.closest('table') === el);
  const cells = rows.map((r) => [...r.children].filter((c) => tag(c) === 'td' || tag(c) === 'th'));
  // For the layout only, or with a table in it: read as normal text.
  const isLayout = /^(presentation|none)$/.test(el.getAttribute('role') ?? '') || el.querySelector('table') !== null;
  if (isLayout || Math.max(0, ...cells.map((r) => r.length)) < 2) {
    return cells
      .flat()
      .map((c) => blocks(c, { ...ctx, depth: ctx.depth + 1 }))
      .filter(Boolean)
      .join('\n\n');
  }
  const grid: string[][] = rows.map(() => []);
  cells.forEach((row, y) => {
    let x = 0;
    for (const cell of row) {
      while (grid[y]![x] !== undefined) x++;
      const text = [...cell.childNodes]
        .map((n) => inline(n, { ...ctx, depth: ctx.depth + 1 }))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      for (let dy = 0; dy < span(cell, 'rowspan') && y + dy < grid.length; dy++) {
        for (let dx = 0; dx < span(cell, 'colspan'); dx++) grid[y + dy]![x + dx] = text;
      }
      x += span(cell, 'colspan');
    }
  });
  const width = Math.max(...grid.map((r) => r.length));
  const line = (row: string[]) => `| ${Array.from({ length: width }, (_, i) => row[i] ?? '').join(' | ')} |`;
  const [head, ...body] = grid.filter((r) => r.length > 0);
  const caption = [...el.children].find((c) => tag(c) === 'caption')?.textContent?.replace(/\s+/g, ' ').trim();
  const lines = [line(head ?? []), line(Array.from({ length: width }, () => '---')), ...body.map(line)];
  return `${caption ? `${escape(caption)}\n\n` : ''}${lines.join('\n')}`;
}

function block(el: Element, ctx: Context): string {
  const name = tag(el);
  const heading = /^h([1-6])$/.exec(name);
  if (heading) {
    const text = inline(el, ctx).replace(/\s+/g, ' ').trim();
    return text ? `${'#'.repeat(Number(heading[1]))} ${text}` : '';
  }
  switch (name) {
    case 'hr':
      return '---';
    case 'ul':
    case 'ol':
      return list(el, ctx);
    case 'table':
      return table(el, ctx);
    case 'pre': {
      const text = (el.textContent ?? '').replace(/^\n|\s+$/g, '');
      if (!text) return '';
      const marks = fence(text, 3);
      const classes = `${el.className} ${el.querySelector('code')?.className ?? ''}`;
      const language = /\blang(?:uage)?-([\w+#-]{1,20})/.exec(classes)?.[1] ?? '';
      return `${marks}${language}\n${text}\n${marks}`;
    }
    case 'blockquote': {
      const text = blocks(el, { ...ctx, depth: ctx.depth + 1 });
      return text ? text.replace(/^/gm, '> ').replace(/^> $/gm, '>') : '';
    }
    case 'dt':
      return wrap(inline(el, ctx), '**').trim();
    default:
      return blocks(el, { ...ctx, depth: ctx.depth + 1 });
  }
}

/** What is in an element, with an empty line between its blocks. */
function blocks(root: Element, ctx: Context): string {
  if (ctx.depth > MAX_DEPTH) return '';
  const out: string[] = [];
  let text = '';
  const flush = () => {
    const done = text.replace(/ +\n/g, (m) => (m.length > 2 ? '  \n' : '\n')).replace(/^\s+|\s+$/g, '');
    if (done) out.push(done);
    text = '';
  };
  for (const node of root.childNodes) {
    if (node.nodeType === 1) {
      const el = node as Element;
      if (isSkipped(el, ctx)) continue;
      const holdsBlocks = !isFormula(el) && [...el.children].some((c) => BLOCKS.has(tag(c)));
      if (BLOCKS.has(tag(el)) || (holdsBlocks && tag(el) !== 'a')) {
        flush();
        const done = block(el, ctx);
        if (done) out.push(done);
        continue;
      }
    }
    text += inline(node, ctx);
  }
  flush();
  return out.join('\n\n');
}

/** The part of a page that has its content. */
export function mainPart(doc: Document): Element {
  const size = (el: Element) => (el.textContent ?? '').trim().length;
  const all = size(doc.body);
  for (const query of ['main', '[role="main"]', '#region-main', 'article', '#content', '#main-content']) {
    const found = [...doc.querySelectorAll(query)];
    // Several articles are a list: then the page has the content.
    if (found.length === 1 && size(found[0]!) > 0 && size(found[0]!) >= all * 0.2) return found[0]!;
  }
  return doc.body;
}

/** Markdown of an element. `whole` keeps what is around the content: the user picked it. */
export function toMarkdown(root: Element, base: string, whole = false): string {
  const ctx = { base, depth: 0, skipAround: !whole };
  const own = whole && BLOCKS.has(tag(root)) ? block(root, ctx) : blocks(root, ctx);
  return own.replace(/\n{3,}/g, '\n\n').trim();
}

export type Part = { title: string; url: string; text: string };

const oneLine = (text: string) => escape(text.replace(/\s+/g, ' ').trim());

/** Pages as one file. Each keeps its title and its link, which `url` has cleaned (cleanUrl). */
export function combine(parts: Part[], title?: string): string {
  const pages = parts.map(({ title: name, url, text }) => {
    const from = url ? `\n\nSource: <${url}>` : '';
    // The page's title is there already.
    const own = /^# (.+)\n*/.exec(text);
    const rest = own && own[1] === oneLine(name) ? text.slice(own[0].length) : text;
    return `# ${oneLine(name) || 'Untitled'}${from}\n\n${rest}`.trim();
  });
  const head = title && parts.length > 1 ? [`# ${oneLine(title)}\n\n${parts.length} pages`] : [];
  return `${[...head, ...pages].join('\n\n---\n\n')}\n`;
}
