// The overlay's Guide tab: a pack's study guide, a section at a time, with a
// search. Its height stays the same, whatever the section: the text scrolls.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';

import { IconChevronLeft, IconChevronRight, IconClose } from '@/components/Icons';
import { motionLevel } from '@/lib/app/theme';
import { blocksIn, findInGuide, textBlocks, type Hit } from '@/lib/pack/guidePages';
import type { GuideSection } from '@/lib/pack/markdown';

/** Where in the guide to go; a new object each time. */
export type Wanted = {
  page: string;
  /** Without "#". */
  anchor: string;
  /** The exercise it explains, to go back to. */
  from: string;
};

/** The section each pack was left at, and how far down, while Prep runs. */
const left = new Map<string, { page: string; top: number }>();
/** Places that were gone to. Coming back to the tab doesn't go there again. */
const visited = new WeakSet<Wanted>();

/** Where to on the page, once it is drawn. */
type Spot = { anchor: string } | { block: number } | { top: number };

type Props = {
  packId: string;
  pages: GuideSection[];
  language: string;
  wanted: Wanted | null;
  /** The overlay is up with nothing over the guide: it may take the focus. */
  ready: boolean;
  onBack: () => void;
  /** The section shown, for "open in the main window". */
  onPage: (id: string) => void;
};

/** Mounted once per pack (its key). */
export function Read({ packId, pages, language, wanted, ready, onBack, onPage }: Props) {
  const [shown, setShown] = useState(() => left.get(packId)?.page ?? pages[0]?.id ?? '');
  const [search, setSearch] = useState('');
  /** 1 to the next section, -1 to one before. */
  const [way, setWay] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const spot = useRef<Spot | null>({ top: left.get(packId)?.top ?? 0 });
  /** Goes up to go to a place, also on the page that is shown. */
  const [moves, setMoves] = useState(0);

  // The guide was written anew and has no such section any more.
  const at = Math.max(0, pages.findIndex((p) => p.id === shown));
  const page = pages[at];
  const html = useMemo(() => ({ __html: page?.html ?? '' }), [page?.html]);

  const texts = useMemo(
    () => pages.map(({ id, title, html: text }) => ({ id, title, blocks: textBlocks(text) })),
    [pages],
  );
  const searching = search.trim().length >= 2;
  const hits = useMemo(() => findInGuide(texts, search), [texts, search]);

  function go(id: string, to: Spot = { top: 0 }) {
    const next = pages.findIndex((p) => p.id === id);
    if (next === -1) return;
    setWay(Math.sign(next - at));
    spot.current = to;
    setShown(id);
    setSearch('');
    setMoves((n) => n + 1);
  }
  const goNow = useRef(go);
  goNow.current = go;

  useEffect(() => {
    if (!wanted || visited.has(wanted)) return;
    visited.add(wanted);
    goNow.current(wanted.page, { anchor: wanted.anchor });
  }, [wanted]);

  const pageId = page?.id ?? '';
  useEffect(() => onPage(pageId), [pageId, onPage]);

  // Before it is on the screen. The list of hits takes the page away, so also
  // when that closes.
  useLayoutEffect(() => {
    const box = scroller.current;
    const text = article.current;
    if (searching || !box || !text) return;
    const to = spot.current ?? { top: left.get(packId)?.top ?? 0 };
    spot.current = null;
    let el: Element | null | undefined = null;
    if ('block' in to) el = blocksIn(text)[to.block]?.el;
    else if ('anchor' in to) el = text.querySelector(`[id="${CSS.escape(to.anchor)}"]`);
    // The heading of the section is its start.
    if (el === text.querySelector('h2')) el = null;
    if (el) box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top - 14;
    else box.scrollTop = 'top' in to ? to.top : 0;
    // Also when nothing scrolls, which would be no event.
    left.set(packId, { page: pageId, top: box.scrollTop });
    // Where to look: it lights up and fades.
    if (el && motionLevel() !== 'off') {
      const light = getComputedStyle(box).getPropertyValue('--pp-mark-yellow');
      el.animate([{ backgroundColor: light }, { backgroundColor: light, offset: 0.4 }, { backgroundColor: 'transparent' }], 1600);
    }
  }, [packId, pageId, moves, searching]);

  useEffect(() => {
    if (ready && !document.activeElement?.closest('.ov-read')) scroller.current?.focus({ preventScroll: true });
  }, [ready]);

  function onKey(e: KeyboardEvent) {
    const typing = e.target === input.current;
    if (e.key === 'Escape' && search) {
      // Not the overlay too.
      e.preventDefault();
      e.stopPropagation();
      setSearch('');
      scroller.current?.focus({ preventScroll: true });
    } else if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      input.current?.select();
    } else if (typing && e.key === 'Enter' && hits[0]) {
      e.preventDefault();
      open(hits[0]);
    } else if (!typing && !(e.target instanceof HTMLSelectElement) && !e.ctrlKey && !e.altKey && !e.metaKey && !searching) {
      const next = e.key === 'ArrowRight' ? pages[at + 1] : e.key === 'ArrowLeft' ? pages[at - 1] : undefined;
      if (!next) return;
      e.preventDefault();
      go(next.id);
    }
  }

  function open(hit: Hit) {
    go(hit.page, { block: hit.block });
    scroller.current?.focus({ preventScroll: true });
  }

  /** A link in the guide; it can lead to another section. */
  function follow(e: MouseEvent) {
    const href = (e.target as Element).closest('a')?.getAttribute('href');
    if (!href?.startsWith('#')) return;
    e.preventDefault();
    try {
      const anchor = decodeURIComponent(href.slice(1));
      const target = pages.find((p) => p.anchors.includes(`#${anchor}`));
      if (target) go(target.id, { anchor });
    } catch {
      /* not an anchor */
    }
  }

  const lang = language === 'auto' ? undefined : language;
  return (
    <div className="ov__body ov-read" role="tabpanel" aria-label="Guide" onKeyDown={onKey}>
      <div className="ov-read__bar">
        {wanted && (
          <button type="button" className="rt-linkbtn ov-read__back fx-appear" onClick={onBack}>
            back to {wanted.from}
          </button>
        )}
        <button
          type="button"
          className="ov__icon"
          title="Section before (←)"
          aria-label="Section before"
          disabled={at === 0}
          onClick={() => go(pages[at - 1].id)}
        >
          <IconChevronLeft />
        </button>
        <select className="ov-read__pages" aria-label="Section" lang={lang} value={pageId} onChange={(e) => go(e.target.value)}>
          {pages.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title || 'Study guide'}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="ov__icon"
          title="Next section (→)"
          aria-label="Next section"
          disabled={at >= pages.length - 1}
          onClick={() => go(pages[at + 1].id)}
        >
          <IconChevronRight />
        </button>
        <span className="ov-read__search">
          <input
            ref={input}
            className="rt-input"
            type="text"
            placeholder="Search"
            title={'Search the guide (Ctrl+F)'}
            aria-label="Search the guide"
            maxLength={100}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          {search && (
            <button
              type="button"
              className="ov-read__clear"
              aria-label="Clear the search"
              onClick={() => {
                setSearch('');
                input.current?.focus();
              }}
            >
              <IconClose size={12} />
            </button>
          )}
        </span>
      </div>
      <div
        ref={scroller}
        className="ov-read__page"
        tabIndex={0}
        role="region"
        aria-label={searching ? 'Found in the guide' : 'Section'}
        lang={lang}
        onScroll={(e) => {
          if (!searching) left.set(packId, { page: pageId, top: e.currentTarget.scrollTop });
        }}
      >
        {searching ? (
          <div className="ov-read__hits">
            {hits.length === 0 && <p className="ov__text">Nothing found.</p>}
            {hits.map((hit) => (
              <button key={`${hit.page}/${hit.block}`} type="button" className="ov-read__hit" onClick={() => open(hit)}>
                <span className="ov-read__where">{hit.title}</span>
                <span>
                  {hit.parts.map((part, i) => (part.found ? <mark key={i}>{part.text}</mark> : part.text))}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <article
            key={pageId}
            ref={article}
            className="guide ov-read__text"
            data-way={way}
            onClick={follow}
            dangerouslySetInnerHTML={html}
          />
        )}
      </div>
    </div>
  );
}
