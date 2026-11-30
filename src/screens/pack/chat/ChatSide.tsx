// The chat beside a pack: a panel that opens and closes, and its button while
// it is closed. A question is about what is on the screen, unless something
// else was picked.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { createPortal } from 'react-dom';

import { ask } from '@/components/Dialogs';
import { IconChat, IconClose, IconPlus, IconSend, IconStop } from '@/components/Icons';
import { leaveCopy, Presence, usePresence } from '@/components/motion/Presence';
import { formatWhen } from '@/lib/app/format';
import { isMacPlatform } from '@/lib/app/hotkey';
import { CHAT_EFFORTS, CHAT_MODELS, CHAT_WIDTHS as WIDTHS } from '@/lib/app/models';
import { readPackFile, type ChatEffort, type Settings } from '@/lib/app/native';
import { readPdfPage } from '@/lib/app/pdf';
import { useSettings } from '@/lib/app/settings';
import {
  findExercise,
  readContext,
  readyQuestions,
  writeContext,
  type ChatContext,
  type Focus,
  type Parts,
  type Target,
} from '@/lib/chat/context';
import { questionTexts, systemText } from '@/lib/chat/prompts';
import { resultOf } from '@/lib/pack/results';
import type { ChatMessage } from '@/lib/store/chats';
import { asApiError } from '@/lib/store/errors';
import type { PackRow } from '@/lib/store/packs';
import { loadPractice } from '@/lib/store/practice';

import { contextOf, MarkBar, markedRange } from '../highlight/MarkBar';
import { markAsked } from '../highlight/paint';
import type { Highlights } from '../highlight/useHighlights';

import { FocusPicker } from './FocusPicker';
import { Thread } from './Thread';
import { useChat } from './useChat';
import { usePanel } from './usePanel';

/** As settings.rs and chat.rs allow (there it is bytes). */
const MAX_QUESTION = 6000;
/** One press of an arrow key on the panel's edge. */
const WIDTH_STEP = 20;

/** Typed and not sent, by pack: kept while other screens are open. */
const drafts = new Map<string, string>();

/** An "Ask Claude" button somewhere in the pack was pressed; a new object each time. */
export type AskAbout = ChatContext;

type Props = {
  pack: PackRow;
  /** The pack's, with "auto" settled. */
  language: string;
  parts: Parts;
  /** What is on the screen. */
  viewed: Focus;
  examMode: boolean;
  /** Goes up when results are saved, here or in the overlay. */
  practised: number;
  request: AskAbout | null;
  highlights: Highlights;
  /** A highlight to show the bar at; a new object each time. */
  wantedHighlight: { id: number } | null;
  onOpen: (to: Target) => void;
};

export function ChatSide({
  pack,
  language,
  parts,
  viewed,
  examMode,
  practised,
  request,
  highlights,
  wantedHighlight,
  onOpen,
}: Props) {
  const { settings, save } = useSettings();
  const panel = usePanel();
  const { open, setOpen } = panel;
  const chat = useChat(pack.id, open);
  const [side, setSide] = useState<HTMLElement | null>(null);
  const [listOpen, setListOpen] = useState(false);
  const [draft, setDraft] = useState(drafts.get(pack.id) ?? '');
  /** Picked to stay. */
  const [pinned, setPinned] = useState<Focus | null>(null);
  /** For the next question only, with the marked passage. */
  const [once, setOnce] = useState<ChatContext | null>(null);
  /** A question being changed, and what was typed before. */
  const [editing, setEditing] = useState<{ id: number; draft: string } | null>(null);
  const [checked, setChecked] = useState<'none' | 'mistakes' | 'right'>('none');
  const input = useRef<HTMLTextAreaElement>(null);
  const aside = useRef<HTMLElement>(null);
  const launcher = useRef<HTMLButtonElement>(null);
  const panelState = usePresence(open, aside, true).state;
  const launcherState = usePresence(!open, launcher).state;
  const mod = isMacPlatform() ? '⌘' : 'Ctrl+';

  const context = useMemo<ChatContext>(
    () => once ?? { focus: pinned ?? viewed, quote: '', picked: pinned !== null },
    [once, pinned, viewed],
  );
  const busy = chat.live !== null || chat.asking !== null;

  // Leaving the pack takes the panel away at once: a copy slides out. The
  // refs are empty by then.
  useLayoutEffect(() => {
    const panelEl = aside.current;
    return () => {
      if (panelEl?.dataset.state !== 'out') leaveCopy(panelEl);
    };
  }, [side, panelState === 'gone']);

  // There once the app has been drawn.
  useEffect(() => setSide(document.getElementById('side')), []);

  useEffect(() => {
    // What is typed while changing a question is not a draft.
    if (!editing) drafts.set(pack.id, draft);
  }, [pack.id, draft, editing]);

  // As tall as its text, up to what chat.css allows.
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [draft, open, listOpen, side, panel.width]);

  const write = () => {
    setListOpen(false);
    setOpen(true);
    // Once it is there.
    window.setTimeout(() => input.current?.focus({ preventScroll: true }), 30);
  };
  /** The newest, for what runs later. */
  const writeNow = useRef(write);
  writeNow.current = write;

  const close = () => {
    const inside = aside.current?.contains(document.activeElement);
    setOpen(false);
    if (inside) window.setTimeout(() => launcher.current?.focus(), 30);
  };

  /** `range`: the passage, which stays marked until it is asked about. */
  const askAbout = (about: ChatContext, range: Range) => {
    markAsked(range);
    setOnce(about);
    write();
  };
  const hasQuote = !!once?.quote;
  useEffect(() => {
    if (!hasQuote) markAsked(null);
  }, [hasQuote]);
  useEffect(() => () => markAsked(null), []);

  useEffect(() => {
    if (!request) return;
    markAsked(null);
    setOnce(request);
    writeNow.current();
  }, [request]);

  // Ctrl+L (⌘L): asks about the marked passage, or opens and closes the chat.
  const onShortcut = useRef<() => void>(() => {});
  onShortcut.current = () => {
    const range = markedRange();
    if (range) {
      const about = contextOf(range, window.getSelection()?.toString() ?? '', viewed, parts);
      window.getSelection()?.removeAllRanges();
      askAbout(about, range);
    } else if (open && aside.current?.contains(document.activeElement)) close();
    else write();
  };
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      // Not with Alt: AltGr is Ctrl+Alt.
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'l') return;
      e.preventDefault();
      if (!document.querySelector('.dlg-backdrop')) onShortcut.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // How the exercise went decides which questions are offered.
  const exerciseId = context.focus.kind === 'exercise' ? context.focus.id : null;
  const exercises = parts.exercises;
  useEffect(() => {
    let current = true;
    const ex = exerciseId && open ? findExercise(exercises, exerciseId) : undefined;
    if (!ex) {
      setChecked('none');
      return;
    }
    loadPractice(pack.id, exercises)
      .then((saved) => {
        const result = resultOf(ex, saved.get(ex.id)?.checked);
        if (current) setChecked(result.max === 0 ? 'none' : result.got < result.max ? 'mistakes' : 'right');
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [pack.id, exercises, exerciseId, open, practised]);

  async function send(text: string, about: ChatContext, replace: number | null): Promise<boolean> {
    const { focus } = about;
    return chat.ask({ text, context: writeContext(about), replace }, async (history) => {
      const page = focus.kind === 'file' ? focus.page : null;
      const [saved, pageText] = await Promise.all([
        loadPractice(pack.id, parts.exercises),
        focus.kind === 'file' && page !== null
          ? // Without it Claude reads the file itself.
            readPackFile(pack.id, focus.path)
              .then((data) => readPdfPage(data, page))
              .catch(() => '')
          : '',
      ]);
      const study = { ...parts, saved, examDate: pack.examDate, examMode, pageText };
      return { ...questionTexts(text, about, study, history), system: systemText(pack, language) };
    });
  }

  async function submit() {
    const text = draft.trim();
    if (!text || busy) return;
    // Cleared at once, so the next one can be typed; back when it can't be asked.
    const was = { draft, once, editing };
    setDraft(editing?.draft ?? '');
    setOnce(null);
    setEditing(null);
    if (await send(text, context, editing?.id ?? null)) return;
    setDraft((now) => (now === (was.editing?.draft ?? '') ? was.draft : now));
    setOnce((now) => now ?? was.once);
    setEditing((now) => now ?? was.editing);
  }

  async function quick(text: string) {
    if (busy) return;
    const was = once;
    setOnce(null);
    // These are always about it.
    if (!(await send(text, { ...context, picked: true }, null))) setOnce((now) => now ?? was);
  }

  function edit(message: ChatMessage) {
    setEditing((now) => ({ id: message.id, draft: now?.draft ?? draft }));
    setDraft(message.text);
    markAsked(null);
    setOnce(readContext(message.context));
    write();
  }

  function stopEditing() {
    setDraft(editing?.draft ?? '');
    setOnce(null);
    setEditing(null);
  }

  function openChat(id: string | null) {
    if (editing) stopEditing();
    setListOpen(false);
    chat.open(id);
    write();
  }

  async function rename(id: string, title: string) {
    const next = (await ask.prompt('Name of this chat', title))?.trim();
    if (next && next !== title) chat.rename(id, next);
  }

  async function remove(id: string, title: string) {
    const ok = await ask.confirm(`Delete the chat “${title}”? This can’t be undone.`, {
      danger: true,
      ok: 'delete',
      safe: true,
    });
    if (!ok) return;
    if (editing && id === chat.chatId) stopEditing();
    chat.remove(id);
  }

  function onInputKey(e: KeyboardEvent) {
    // Enter can also end a composed character.
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    } else if (e.key === 'ArrowUp' && draft === '' && !busy && !editing) {
      const last = chat.messages.findLast((m) => m.role === 'user');
      if (!last) return;
      e.preventDefault();
      edit(last);
    }
  }

  function onPanelKey(e: KeyboardEvent) {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    if (listOpen) setListOpen(false);
    else if (editing) stopEditing();
    else close();
  }

  function onGrip(e: PointerEvent<HTMLDivElement>) {
    if (e.button !== 0) return;
    e.preventDefault();
    const grip = e.currentTarget;
    const right = aside.current?.getBoundingClientRect().right ?? window.innerWidth;
    let width = panel.width;
    grip.setPointerCapture(e.pointerId);
    const move = (m: globalThis.PointerEvent) => {
      width = right - m.clientX;
      panel.setWidth(width, false);
    };
    const end = () => {
      grip.removeEventListener('pointermove', move);
      grip.removeEventListener('pointerup', end);
      grip.removeEventListener('pointercancel', end);
      panel.setWidth(width, true);
    };
    grip.addEventListener('pointermove', move);
    grip.addEventListener('pointerup', end);
    grip.addEventListener('pointercancel', end);
  }

  function onGripKey(e: KeyboardEvent) {
    const step = e.key === 'ArrowLeft' ? WIDTH_STEP : e.key === 'ArrowRight' ? -WIDTH_STEP : 0;
    if (!step) return;
    e.preventDefault();
    panel.setWidth(panel.width + step, true);
  }

  /** For the next question; an answer being written keeps its own. */
  function choose(changes: Partial<Pick<Settings, 'chatModel' | 'chatEffort'>>) {
    if (!settings) return;
    chat.setError(null);
    save({ ...settings, ...changes }).catch((err) => chat.setError(asApiError(err).message));
  }

  if (!side) return null;
  const title = chat.chats.find((c) => c.id === chat.chatId)?.title ?? 'New chat';
  const model = settings?.chatModel ?? 'opus';
  const models = CHAT_MODELS.some(([m]) => m === model) ? CHAT_MODELS : [...CHAT_MODELS, [model, model] as const];
  const questions = busy || draft || editing ? [] : readyQuestions(context, checked);

  const panelView = (
    <aside
      ref={aside}
      className="ct"
      data-state={panelState}
      inert={panelState === 'out'}
      aria-label="Chat with Claude"
      onKeyDown={onPanelKey}
    >
      <div
        className="ct-grip"
        role="separator"
        aria-orientation="vertical"
        aria-label="Width of the chat"
        aria-valuemin={WIDTHS.min}
        aria-valuemax={WIDTHS.max}
        aria-valuenow={panel.width}
        tabIndex={0}
        title="Drag to resize, double-click to reset"
        onPointerDown={onGrip}
        onDoubleClick={() => panel.setWidth(WIDTHS.normal, true)}
        onKeyDown={onGripKey}
      />
      <header className="ct-head">
        <button
          type="button"
          className="ct-title"
          aria-expanded={listOpen}
          title={listOpen ? 'Back to the chat' : 'Your chats about this pack'}
          onClick={() => setListOpen(!listOpen)}
        >
          <span key={listOpen ? '' : title} className="ct-title__text">
            {listOpen ? 'Chats' : title}
          </span>
          <span className="fx-arrow" aria-hidden="true">
            ▾
          </span>
        </button>
        <button type="button" className="ct-icon" title="New chat" aria-label="New chat" onClick={() => openChat(null)}>
          <IconPlus />
        </button>
        <button type="button" className="ct-icon" title={`Close (${mod}L)`} aria-label="Close the chat" onClick={close}>
          <IconClose />
        </button>
      </header>

      <Presence when={chat.error} motion="fold" className="ct-error">
        {(text) => (
          <div className="rt-note rt-note--err ct-problem" role="alert">
            {text}
          </div>
        )}
      </Presence>

      <div className="ct-rest">
        {/* Comes down over the chat, which stays as it is. */}
        <Presence when={listOpen} motion="own" className="ct-list">
          {chat.chats.length === 0 && <div className="rt-empty">No chats about this pack yet.</div>}
          {chat.chats.map((c) => (
            <div key={c.id} className={`ct-chat${c.id === chat.chatId ? ' is-current' : ''}`}>
              <button type="button" className="ct-chat__open" onClick={() => openChat(c.id)}>
                <span className="ct-chat__title">{c.title}</span>
                <span className="ct-chat__when">{chat.busy.has(c.id) ? 'answering…' : formatWhen(c.updatedAt)}</span>
              </button>
              <button type="button" className="rt-linkbtn" onClick={() => void rename(c.id, c.title)}>
                rename
              </button>
              <button type="button" className="rt-linkbtn" onClick={() => void remove(c.id, c.title)}>
                delete
              </button>
            </div>
          ))}
        </Presence>
        <div className="ct-under" inert={listOpen}>
        <Thread
          packId={pack.id}
          chat={chat}
          language={language}
          parts={parts}
          onOpen={onOpen}
          onEdit={edit}
          onAgain={(m) => void send(m.text, readContext(m.context), m.id)}
          empty={
            <div className="ct-empty">
              <p className="ct-empty__title">Ask about what you are learning</p>
              <p>
                Claude knows which section, exercise or page you are looking at, and can read the whole pack. Mark a
                passage to highlight it or to ask about just that.
              </p>
              <p>
                <kbd className="rt-kbd">{mod}L</kbd> opens and closes the chat.
              </p>
            </div>
          }
        />

        <form
          className="ct-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Presence when={questions.length > 0 && questions} motion="fold">
            {(offered) => (
              <div className="ct-ready" role="group" aria-label="Ready questions">
                {offered.map((q) => (
                  <button key={q.label} type="button" className="ct-chip" title={q.text} onClick={() => void quick(q.text)}>
                    {q.label}
                  </button>
                ))}
              </div>
            )}
          </Presence>
          <Presence when={editing} motion="fold">
            <p className="ct-note ct-editing">
              Changing a question. What came after it will be replaced.
              <button type="button" className="rt-linkbtn" onClick={stopEditing}>
                cancel
              </button>
            </p>
          </Presence>
          <FocusPicker
            focus={context.focus}
            fixed={pinned !== null || once !== null}
            parts={parts}
            onPick={(focus) => {
              // A passage belongs to where it was marked.
              setOnce(null);
              setPinned(focus);
              input.current?.focus({ preventScroll: true });
            }}
          />
          <Presence when={context.quote} motion="fold">
            {(quote) => (
            <div className="ct-quoted">
              <blockquote className="ct-quote">{quote}</blockquote>
              <button
                type="button"
                className="ct-icon"
                title="Ask without this passage"
                aria-label="Ask without this passage"
                onClick={() => setOnce({ ...context, quote: '' })}
              >
                <IconClose />
              </button>
            </div>
            )}
          </Presence>
          <textarea
            ref={input}
            className="rt-input ct-input"
            rows={2}
            maxLength={MAX_QUESTION}
            placeholder={context.quote ? 'Ask about this passage…' : 'Ask a question…'}
            aria-label="Your question"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onInputKey}
          />
          <div className="ct-foot">
            <select
              className="ct-select"
              aria-label="Model"
              title="Who answers"
              value={model}
              onChange={(e) => choose({ chatModel: e.target.value })}
            >
              {models.map(([value, name]) => (
                <option key={value} value={value}>
                  {name}
                </option>
              ))}
            </select>
            <select
              className="ct-select"
              aria-label="Effort"
              title="How long Claude thinks before it answers"
              value={settings?.chatEffort ?? 'medium'}
              onChange={(e) => choose({ chatEffort: e.target.value as ChatEffort })}
            >
              {CHAT_EFFORTS.map((effort) => (
                <option key={effort} value={effort}>
                  {effort} effort
                </option>
              ))}
            </select>
            {examMode && (
              <span className="ct-exam fx-appear" title="Claude is told not to give away solutions you haven't checked">
                exam mode: hints only
              </span>
            )}
            <span className="pp-bar__spacer" />
            {busy ? (
              <button
                type="button"
                className="rt-btn rt-btn--sm ct-send"
                title="Stop"
                aria-label="Stop the answer"
                disabled={!chat.live}
                onClick={chat.stop}
              >
                <IconStop />
              </button>
            ) : (
              <button
                type="submit"
                className="rt-btn rt-btn--sm rt-btn--primary ct-send"
                title="Send (Enter). Shift+Enter starts a new line."
                aria-label="Send"
                disabled={!draft.trim()}
              >
                <IconSend />
              </button>
            )}
          </div>
        </form>
        </div>
      </div>
    </aside>
  );

  return createPortal(
    <>
      {panelState !== 'gone' && panelView}
      {launcherState !== 'gone' && (
        <button
          ref={launcher}
          type="button"
          className="ct-launch"
          data-state={launcherState}
          inert={launcherState === 'out'}
          title={`Ask Claude about this pack (${mod}L)`}
          onClick={() => write()}
        >
          <IconChat />
          Ask Claude
          {chat.busy.size > 0 || chat.asking ? (
            <span className="run-dot is-live" role="img" aria-label="answering" />
          ) : (
            chat.unread && <span className="fl-dot" role="img" aria-label="new answer" />
          )}
        </button>
      )}
      <MarkBar viewed={viewed} parts={parts} highlights={highlights} wanted={wantedHighlight} onAsk={askAbout} />
    </>,
    side,
  );
}
