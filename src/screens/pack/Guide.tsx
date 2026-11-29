// A pack's study guide: its contents on the left, the page on the right. While
// Claude writes it, it is read again and only new or changed sections are
// drawn again.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type RefObject } from 'react';

import { motionLevel } from '@/lib/app/theme';
import type { GuideSection } from '@/lib/pack/markdown';
import type { Highlight } from '@/lib/store/highlights';

import { canHighlight, clearHighlights, drawHighlights, highlightRange } from './highlight/paint';

/** A rendered section. Memoised by its HTML, so scrolling and reading again leave it alone. */
function Section({ html, isNew }: { html: string; isNew: boolean }) {
  const content = useMemo(() => ({ __html: html }), [html]);
  // Decided when it appears.
  const [rises] = useState(isNew);
  return <section className={rises ? 'fx-rise' : undefined} dangerouslySetInnerHTML={content} />;
}

/** Follows links inside a guide; the router would take "#1-risiko" for a screen. */
export function followAnchor(e: MouseEvent<HTMLElement>) {
  const href = (e.target as Element).closest('a')?.getAttribute('href');
  if (!href?.startsWith('#')) return;
  e.preventDefault();
  goTo(e.currentTarget, decodeURIComponent(href.slice(1)));
}

function goTo(page: HTMLElement, id: string) {
  page
    .querySelector(`[id="${CSS.escape(id)}"]`)
    ?.scrollIntoView({ block: 'start', behavior: motionLevel() === 'full' ? 'smooth' : 'auto' });
}

/** The section being read: the last one that starts above this line of the window. */
const READING_LINE = 120;

function useCurrentSection(page: RefObject<HTMLElement | null>, sections: GuideSection[]): string {
  const [current, setCurrent] = useState('');
  useEffect(() => {
    const look = () => {
      const heads = [...(page.current?.querySelectorAll('section > h2') ?? [])];
      const past = heads.filter((h) => h.getBoundingClientRect().top < READING_LINE);
      setCurrent((past.at(-1) ?? heads[0])?.id ?? '');
    };
    look();
    window.addEventListener('scroll', look, { passive: true });
    return () => window.removeEventListener('scroll', look);
  }, [page, sections]);
  return current;
}

type Props = {
  sections: GuideSection[];
  language: string;
  /** An anchor to go to, without "#"; `onWent` once it is there. */
  to: string | null;
  onWent: () => void;
  /** The section being read, by its anchor; "" when there is none. */
  onView: (id: string) => void;
  /** null while they are read. */
  highlights: Highlight[] | null;
  /** One picked in the list, once it is on the screen. */
  onHighlight: (id: number) => void;
  /** Take one away whose text isn't in the guide any more. */
  onForget: (highlight: Highlight) => void;
};

/** How far down the window a highlight is put that was picked in the list. */
const HIGHLIGHT_AT = 0.35;

export function Guide({ sections, language, to, onWent, onView, highlights, onHighlight, onForget }: Props) {
  const page = useRef<HTMLElement>(null);
  const toc = useRef<HTMLElement>(null);
  const contents = sections.filter((s) => s.id);
  const current = useCurrentSection(page, sections);
  useEffect(() => onView(current), [current, onView]);
  // The contents may be longer than their place. By hand: scrollIntoView
  // would stop the page where it is while it glides to a section.
  useEffect(() => {
    const item = toc.current?.querySelector('.is-current')?.getBoundingClientRect();
    if (!toc.current || !item) return;
    const box = toc.current.getBoundingClientRect();
    if (item.left < box.left || item.right > box.right) toc.current.scrollLeft += item.left - box.left;
    if (item.top < box.top || item.bottom > box.bottom) toc.current.scrollTop += item.top - box.top;
  }, [current]);
  // Drawn again when the guide's text changed, and before it is on the screen.
  const [found, setFound] = useState<ReadonlySet<number>>(new Set());
  const drew = useRef(false);
  useLayoutEffect(() => {
    if (!page.current || !highlights) return;
    setFound(drawHighlights(page.current, highlights, drew.current));
    drew.current = true;
  }, [sections, highlights]);
  useEffect(() => clearHighlights, []);

  function goToHighlight(h: Highlight) {
    const box = highlightRange(h.id)?.getBoundingClientRect();
    if (!box) return onForget(h);
    window.scrollTo({
      top: window.scrollY + box.top - window.innerHeight * HIGHLIGHT_AT,
      behavior: motionLevel() === 'full' ? 'smooth' : 'auto',
    });
    onHighlight(h.id);
  }

  // Sections that come later rise in; the ones there at first don't.
  const [shown, setShown] = useState(false);
  useEffect(() => setShown(true), []);

  useEffect(() => {
    if (!to || !page.current) return;
    goTo(page.current, to);
    onWent();
  }, [to, onWent]);

  return (
    <div className="gd">
      <nav ref={toc} className="gd-toc" aria-label="Contents">
        {contents.map((s) => (
          <button
            key={s.id}
            type="button"
            className={`gd-toc__item${s.id === current ? ' is-current' : ''}`}
            aria-current={s.id === current ? 'location' : undefined}
            onClick={() => page.current && goTo(page.current, s.id)}
          >
            {s.title}
          </button>
        ))}
        {canHighlight && highlights && highlights.length > 0 && (
          <>
            <div className="rt-label gd-toc__label">highlights</div>
            {highlights.map((h) => (
              <button
                key={h.id}
                type="button"
                className={`gd-toc__item gd-hl is-${h.color}${found.has(h.id) ? '' : ' is-lost'}`}
                title={found.has(h.id) ? h.anchor.text : 'Not in the guide any more. Click to remove it.'}
                onClick={() => goToHighlight(h)}
              >
                <span className="gd-hl__dot" aria-hidden="true" />
                <span className="gd-hl__text">{h.anchor.text}</span>
              </button>
            ))}
          </>
        )}
      </nav>
      <article ref={page} className="guide gd-page" lang={language === 'auto' ? undefined : language} onClick={followAnchor}>
        {sections.map((s) => (
          <Section key={s.id} html={s.html} isNew={shown} />
        ))}
      </article>
    </div>
  );
}
