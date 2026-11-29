// Whether the chat is open and how wide it is: shown at once, kept in
// settings.json (chatOpen, chatWidth), and told to chat.css, which makes room.

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { CHAT_WIDTHS as WIDTHS } from '@/lib/app/models';
import { useSettings } from '@/lib/app/settings';
import { motionLevel } from '@/lib/app/theme';

/** As long as the panel takes (chat.css). */
const GLIDE = { in: 300, out: 260 };

/**
 * Makes room for the panel, or takes it back. The page is laid out once and
 * then glides to its new place: changing its width bit by bit would break
 * its lines anew in every frame.
 */
function makeRoom(open: boolean, animate: boolean): void {
  const root = document.documentElement;
  const app = document.querySelector<HTMLElement>('.pp-app');
  const before = app?.getBoundingClientRect().left ?? 0;
  if (open) root.dataset.chat = 'open';
  else delete root.dataset.chat;
  const by = before - (app?.getBoundingClientRect().left ?? 0);
  if (!animate || !app || Math.abs(by) < 1 || motionLevel() !== 'full') return;
  app.animate([{ translate: `${by}px 0` }, { translate: '0 0' }], {
    duration: open ? GLIDE.in : GLIDE.out,
    easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)',
  });
}

type Choice = { chatOpen?: boolean; chatWidth?: number };

export type Panel = {
  open: boolean;
  width: number;
  setOpen: (open: boolean) => void;
  /** While it is dragged; `save` at the end. */
  setWidth: (width: number, save: boolean) => void;
};

export function usePanel(): Panel {
  const { settings, save } = useSettings();
  const [chosen, setChosen] = useState<Choice>({});
  const open = chosen.chatOpen ?? settings?.chatOpen ?? false;
  const width = chosen.chatWidth ?? settings?.chatWidth ?? WIDTHS.normal;

  const keep = useCallback(
    (choice: Choice) => {
      // Not remembered, still applied.
      if (settings) save({ ...settings, ...choice }).catch(() => {});
    },
    [settings, save],
  );

  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--chat-w', `${width}px`);
  }, [width]);
  // Not when the pack is opened: its screen has its own entrance.
  const placed = useRef(false);
  useLayoutEffect(() => {
    makeRoom(open, placed.current);
    placed.current = true;
  }, [open]);
  useEffect(() => () => makeRoom(false, false), []);

  return {
    open,
    width,
    setOpen: (next) => {
      setChosen((c) => ({ ...c, chatOpen: next }));
      if (next !== open) keep({ chatOpen: next, chatWidth: width });
    },
    setWidth: (next, done) => {
      const chatWidth = Math.round(Math.min(Math.max(next, WIDTHS.min), WIDTHS.max));
      setChosen((c) => ({ ...c, chatWidth }));
      if (done) keep({ chatOpen: open, chatWidth });
    },
  };
}
