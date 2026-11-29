// The small bar at a marked passage, or at a highlight that was clicked:
// highlight it in a colour, ask Claude about it, or take the highlight away.

import { useCallback, useEffect, useRef, useState } from 'react';

import { IconChat, IconTrash } from '@/components/Icons';
import { usePresence } from '@/components/motion/Presence';
import { findExercise, MAX_QUOTE, type ChatContext, type Focus, type Parts } from '@/lib/chat/context';
import { anchorText } from '@/lib/highlight/anchor';
import { COLORS, type Color } from '@/lib/store/highlights';

import { anchorOf, guidePage, highlightAt, highlightRange, textBoxes } from './paint';
import type { Highlights } from './useHighlights';

/** Where passages can be asked about. Only the guide's can be highlighted. */
const PLACES = '.dv, .ct-answer';
/** The selection changes with every letter passed. */
const SETTLE = 120;
/** Half of the widest bar, and its height: for staying in the window. */
const HALF = 125;
const HEIGHT = 44;

const elementOf = (node: Node | null) => (node instanceof Element ? node : (node?.parentElement ?? null));

/** What a passage is in; `viewed` where that can't be told. */
function focusAround(node: Node, viewed: Focus, parts: Parts): Focus {
  const el = elementOf(node);
  const ex = findExercise(parts.exercises, el?.closest<HTMLElement>('[data-ex]')?.dataset.ex ?? '');
  if (ex) return { kind: 'exercise', id: ex.id, title: ex.title };
  const id = el?.closest('.gd-page > section')?.querySelector(':scope > h2')?.id;
  const section = id ? parts.sections.find((s) => s.id === id) : undefined;
  return section ? { kind: 'section', id: section.id, title: section.title } : viewed;
}

/** The marked passage, if it can be asked about. */
export function markedRange(): Range | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const inPlace = [range.startContainer, range.endContainer].every((n) => elementOf(n)?.closest(PLACES));
  return inPlace && range.toString().trim().length >= 2 ? range.cloneRange() : null;
}

/** A passage as what a question is about. `text` as the selection writes it, with its lines. */
export function contextOf(range: Range, text: string, viewed: Focus, parts: Parts): ChatContext {
  const whole = text.trim();
  const quote = whole.length > MAX_QUOTE ? `${whole.slice(0, MAX_QUOTE)}…` : whole;
  return { focus: focusAround(range.startContainer, viewed, parts), quote, picked: true };
}

/** A marked passage, or a highlight. */
type At = { range: Range; id: number | null };
type Place = { left: number; top: number; below: boolean };

/** Above the first line, or below the last when there is no room; null when it is scrolled away. */
function placeFor(range: Range): Place | null {
  const boxes = textBoxes(range).filter((b) => b.bottom > 0 && b.top < window.innerHeight);
  if (boxes.length === 0) return null;
  const [first, last] = [boxes[0], boxes[boxes.length - 1]];
  const below = first.top < HEIGHT + 12;
  const box = below ? last : first;
  return {
    left: Math.min(Math.max(box.left + box.width / 2, HALF + 6), window.innerWidth - HALF - 16),
    top: below ? Math.min(last.bottom + 8, window.innerHeight - HEIGHT - 8) : first.top - HEIGHT - 4,
    below,
  };
}

type Props = {
  viewed: Focus;
  parts: Parts;
  highlights: Highlights;
  /** A highlight to show the bar at, from the list; a new object each time. */
  wanted: { id: number } | null;
  onAsk: (context: ChatContext, range: Range) => void;
};

export function MarkBar({ viewed, parts, highlights, wanted, onAsk }: Props) {
  const [at, setAt] = useState<At | null>(null);
  const [place, setPlace] = useState<Place | null>(null);
  const bar = useRef<HTMLDivElement>(null);
  const { state, value } = usePresence(at && place && { at, place }, bar);
  const now = useRef(at);
  now.current = at;
  /** Put the focus in it once it is there. */
  const enter = useRef(false);

  const show = useCallback((next: At | null) => {
    setAt(next);
    setPlace(next && placeFor(next.range));
  }, []);

  useEffect(() => {
    let timer = 0;
    let frame = 0;
    let pressed = false;
    const look = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (pressed) return;
        const range = markedRange();
        if (range) show({ range, id: null });
        // A highlight's bar doesn't go with the selection.
        else if (now.current?.id === null) show(null);
      }, SETTLE);
    };
    const follow = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => now.current && setPlace(placeFor(now.current.range)));
    };
    const down = (e: PointerEvent) => {
      if (bar.current?.contains(e.target as Node)) return;
      pressed = true;
      enter.current = false;
      show(null);
    };
    const up = () => {
      pressed = false;
      look();
    };
    const click = (e: MouseEvent) => {
      const el = e.target as Element;
      if (!el.closest('.gd-page') || el.closest('a') || markedRange()) return;
      const id = highlightAt(e.clientX, e.clientY);
      const range = id === null ? null : highlightRange(id);
      if (range) show({ range, id });
    };
    // Before the chat: Esc closes what is on top.
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !now.current) return;
      e.preventDefault();
      e.stopPropagation();
      window.getSelection()?.removeAllRanges();
      show(null);
    };
    // Highlights can be clicked, which text doesn't show by itself.
    let over = 0;
    const move = (e: PointerEvent) => {
      const page = guidePage();
      if (!page) return;
      cancelAnimationFrame(over);
      over = requestAnimationFrame(() => {
        const on = e.buttons === 0 && page.contains(e.target as Node) && highlightAt(e.clientX, e.clientY) !== null;
        page.classList.toggle('is-over-highlight', on);
      });
    };
    document.addEventListener('selectionchange', look);
    document.addEventListener('pointerdown', down);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
    document.addEventListener('pointermove', move, { passive: true });
    document.addEventListener('click', click);
    document.addEventListener('keydown', key, true);
    // Of the page, and of anything in it.
    document.addEventListener('scroll', follow, true);
    window.addEventListener('resize', follow);
    return () => {
      window.clearTimeout(timer);
      cancelAnimationFrame(frame);
      cancelAnimationFrame(over);
      document.removeEventListener('selectionchange', look);
      document.removeEventListener('pointerdown', down);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      document.removeEventListener('pointermove', move);
      document.removeEventListener('click', click);
      document.removeEventListener('keydown', key, true);
      document.removeEventListener('scroll', follow, true);
      window.removeEventListener('resize', follow);
    };
  }, [show]);

  useEffect(() => {
    if (!wanted) return;
    const range = highlightRange(wanted.id);
    if (!range) return;
    enter.current = true;
    show({ range, id: wanted.id });
  }, [wanted, show]);

  // For the keyboard, which can't click on text. Only once the bar is there:
  // the page may still be on its way to the highlight.
  useEffect(() => {
    if (!enter.current || state === 'gone' || state === 'out') return;
    enter.current = false;
    bar.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [state, wanted]);

  // Its text was taken out, or another tab is open.
  const list = highlights.list;
  useEffect(() => {
    const open = now.current;
    if (open && (!open.range.startContainer.isConnected || (open.id !== null && !list?.some((h) => h.id === open.id)))) {
      show(null);
    }
  }, [list, viewed, show]);

  if (state === 'gone' || !value) return null;
  const { id, range } = value.at;
  const saved = id === null ? null : (list?.find((h) => h.id === id) ?? null);
  const anchor = saved ? saved.anchor : anchorOf(range);

  async function pick(color: Color) {
    if (saved) return highlights.recolor(saved.id, color);
    if (!anchor) return;
    const added = await highlights.add(anchor, color);
    window.getSelection()?.removeAllRanges();
    // The bar stays, now at the highlight: asking about it comes next.
    if (added !== null) show({ range, id: added });
  }

  function askAbout() {
    const text = saved ? anchorText(saved.anchor) : window.getSelection()?.toString() || range.toString();
    const context = contextOf(range, text, viewed, parts);
    window.getSelection()?.removeAllRanges();
    show(null);
    onAsk(context, range);
  }

  return (
    <div
      ref={bar}
      className={`hl-bar${value.place.below ? ' is-below' : ''}`}
      data-state={state}
      inert={state === 'out'}
      role="toolbar"
      aria-label={saved ? 'Highlight' : 'Marked passage'}
      style={{ left: value.place.left, top: value.place.top }}
      // Pressing a button must not clear the passage.
      onPointerDown={(e) => e.preventDefault()}
      onMouseDown={(e) => e.preventDefault()}
    >
      {anchor &&
        COLORS.map((color) => (
          <button
            key={color}
            type="button"
            className={`hl-color is-${color}`}
            title={saved ? `Make it ${color}` : `Highlight in ${color}`}
            aria-label={saved ? `Make it ${color}` : `Highlight in ${color}`}
            aria-pressed={saved ? saved.color === color : undefined}
            onClick={() => void pick(color)}
          />
        ))}
      <button type="button" className="hl-ask" onClick={askAbout}>
        <IconChat size={16} />
        Ask Claude
      </button>
      {saved && (
        <button
          type="button"
          className="hl-remove"
          title="Remove the highlight"
          aria-label="Remove the highlight"
          onClick={() => {
            show(null);
            highlights.remove(saved.id);
          }}
        >
          <IconTrash />
        </button>
      )}
    </div>
  );
}
