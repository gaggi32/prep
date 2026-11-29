// The one way text from a pack or a chat becomes HTML: the guide, Claude's
// answers, and the inline Markdown in exercises (formats.md). HTML in the text is never let through,
// so the result is safe for innerHTML. Nothing else may put pack text there.

import MarkdownIt from 'markdown-it';
import container from 'markdown-it-container';

import { bare } from './glance';
import { uiWords } from './language';
import { slug } from './slug';

type Token = ReturnType<MarkdownIt['parse']>[number];

// ---------------------------------------------------------------------- the guide

type GuideEnv = {
  lang: string;
  /** Which links stay links, besides starting with "#"; all when left out. */
  links?: (href: string) => boolean;
};

const openBlock = (name: string, title = '') =>
  `<div class="g-${name}">${title && `<div class="g-title">${title}</div>`}\n`;

function makeGuide(): MarkdownIt {
  const md = new MarkdownIt({ html: false, breaks: true, linkify: false, typographer: false });
  // No pictures (formats.md): they could only point out of the pack.
  md.disable('image');

  /** One of the ::: blocks; `open` makes its start from the text after the name. */
  const block = (name: string, open: (title: string, env: GuideEnv) => string, close = '</div>\n') =>
    // Its types are for another version of markdown-it's.
    md.use(container as unknown as (md: MarkdownIt, ...params: unknown[]) => void, name, {
      validate: (params: string) => params.trim().split(/\s+/)[0] === name,
      render: (tokens: Token[], i: number, _options: unknown, env: GuideEnv) =>
        tokens[i].nesting === 1 ? open(tokens[i].info.trim().slice(name.length).trim(), env) : close,
    });
  for (const name of ['formula', 'box']) block(name, (title) => openBlock(name, title && md.renderInline(title)));
  block('checklist', () => openBlock('checklist'));
  block('tip', (_title, { lang }) => {
    const label = md.utils.escapeHtml(uiWords(lang).examTip);
    return `${openBlock('tip')}<span class="g-tip__label">${label}: </span>\n`;
  });
  block('columns', () => `<div class="g-columns">${openBlock('box')}`, '</div></div>\n');

  // A line "+++" starts the next column. Outside of columns it is text.
  md.block.ruler.before(
    'hr',
    'column',
    (state, line, _end, silent) => {
      if (state.src.slice(state.bMarks[line], state.eMarks[line]).trimEnd() !== '+++') return false;
      const last = state.tokens.findLast((t) => /^container_columns_(open|close)$/.test(t.type));
      if (last?.nesting !== 1) return false;
      if (silent) return true;
      state.push('column', '', 0);
      state.line = line + 1;
      return true;
    },
    { alt: ['paragraph', 'reference', 'blockquote', 'list'] },
  );
  md.renderer.rules.column = () => `</div>${openBlock('box')}`;

  // {{term}}: the same term in the second language.
  md.inline.ruler.push('term', (state, silent) => {
    const found = /^\{\{\s*(.+?)\s*\}\}/.exec(state.src.slice(state.pos, state.posMax));
    if (!found) return false;
    if (!silent) state.push('term', '', 0).content = found[1];
    state.pos += found[0].length;
    return true;
  });
  md.renderer.rules.term = (tokens, i) => `<span class="g-term">(${md.utils.escapeHtml(tokens[i].content)})</span>`;

  // Wide tables scroll by themselves instead of widening the page.
  md.renderer.rules.table_open = () => '<div class="g-table"><table>\n';
  md.renderer.rules.table_close = () => '</table></div>\n';

  // Only links inside the guide work; of any other just the words are left.
  md.core.ruler.push('inner_links', (state) => {
    const { links } = state.env as GuideEnv;
    const inner = (href: string | null) => !!href?.startsWith('#') && (!links || links(href));
    for (const t of state.tokens) {
      // Links don't nest.
      let keep = true;
      for (const c of t.children ?? []) {
        if (c.type === 'link_open') keep = inner(c.attrGet('href'));
        if ((c.type === 'link_open' || c.type === 'link_close') && !keep) {
          c.tag = 'span';
          c.attrs = null;
        }
      }
    }
  });
  return md;
}

const guide = makeGuide();

export type GuideSection = {
  /** Its anchor without "#"; "" for what comes before the first section. */
  id: string;
  /** Plain text. */
  title: string;
  html: string;
  /** As it is in the file. */
  text: string;
  /** The anchors in it, with "#". */
  anchors: string[];
};

/**
 * The guide as HTML, one piece per `##` section. Headings get the anchors
 * coverage.json uses (slug); the second of two equal ones gets "-2".
 */
export function renderGuide(text: string, lang: string): GuideSection[] {
  const env: GuideEnv = { lang };
  const source = text.replace(/^﻿/, '');
  const tokens = guide.parse(source, env);
  const used = new Set<string>();
  /** `from`: the line it starts at. */
  type Part = Omit<GuideSection, 'html' | 'text'> & { tokens: Token[]; from: number };
  let part: Part = { id: '', title: '', anchors: [], tokens: [], from: 0 };
  const parts = [part];
  tokens.forEach((t, i) => {
    if (t.type === 'heading_open' && (t.tag === 'h2' || t.tag === 'h3')) {
      const heading = tokens[i + 1].content;
      const name = slug(heading);
      let id = name;
      for (let n = 2; used.has(id); n++) id = `${name}-${n}`;
      used.add(id);
      t.attrSet('id', id);
      // Not a heading inside a block or a list, which has to stay whole.
      if (t.tag === 'h2' && t.level === 0) {
        part = { id, title: bare(heading), anchors: [], tokens: [], from: t.map?.[0] ?? 0 };
        parts.push(part);
      }
      part.anchors.push(`#${id}`);
    }
    part.tokens.push(t);
  });
  const lines = source.split(/\r\n?|\n/);
  return parts
    .map(({ tokens: own, from, ...p }, i) => ({
      ...p,
      html: own.length > 0 ? guide.renderer.render(own, guide.options, env) : '',
      text: lines.slice(from, parts[i + 1]?.from).join('\n'),
    }))
    .filter((_, i) => parts[i].tokens.length > 0);
}

/**
 * An answer in the chat, with the guide's blocks and terms. Its headings have
 * no anchors, which are the guide's. Only links `links` agrees to stay.
 */
export function renderAnswer(text: string, lang: string, links: (href: string) => boolean): string {
  const env: GuideEnv = { lang, links };
  return guide.render(text, env);
}

// ------------------------------------------------------- inline text in exercises

// Bold, italic and line breaks; "- " lines are done below. Not markdown-it's
// own lists: they would also take "3. Säule" for one.
const inline = new MarkdownIt('zero', { html: false, breaks: true }).enable(['emphasis', 'newline', 'escape']);

/** An exercise's text (a lead, a question, an explanation …) as HTML. */
export function renderText(text: string): string {
  const out: string[] = [];
  let lines: string[] = [];
  let items: string[] = [];
  const endLines = () => {
    const joined = lines.join('\n').trim();
    if (joined) out.push(`<span>${inline.renderInline(joined)}</span>`);
    lines = [];
  };
  const endItems = () => {
    if (items.length) out.push(`<ul>${items.map((item) => `<li>${inline.renderInline(item)}</li>`).join('')}</ul>`);
    items = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const item = /^\s*- +(.*)$/.exec(line);
    if (item) {
      endLines();
      items.push(item[1]);
    } else {
      endItems();
      lines.push(line);
    }
  }
  endLines();
  endItems();
  return out.join('');
}
