// The messages of a chat, and the answer being written.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';

import { Presence } from '@/components/motion/Presence';
import { Elapsed } from '@/components/RunBand';
import { focusLabel, hasTarget, readContext, targetOf, type Focus, type Parts, type Target } from '@/lib/chat/context';
import { formatTime } from '@/lib/app/format';
import type { LiveChat } from '@/lib/app/native';
import { renderAnswer } from '@/lib/pack/markdown';
import type { ChatMessage } from '@/lib/store/chats';

import { splitAnswer } from '@/lib/chat/files';

import { FileCard } from './FileCard';
import type { Chat } from './useChat';

/** An answer that isn't saved yet. */
const WAITING = 'waiting';
/** A question that isn't saved yet: its buttons come with its id. */
const NEW_QUESTION: ChatMessage = {
  id: 0,
  role: 'user',
  text: '',
  context: null,
  status: 'done',
  error: null,
  waitUntil: null,
  model: null,
};

/** This close to the end, new text keeps it at the end. */
const NEAR_END = 60;

/** Where a question's part of the pack can be opened. */
function placeOf(focus: Focus): Target | null {
  return focus.kind === 'pack' || focus.kind === 'objective' ? null : focus;
}

type AnswerProps = { text: string; language: string; parts: Parts; onOpen: (to: Target) => void };

function Answer({ text, language, parts, onOpen }: AnswerProps) {
  const html = useMemo(
    () => ({ __html: renderAnswer(text, language, (href) => hasTarget(targetOf(href), parts)) }),
    [text, language, parts],
  );
  const follow = (e: MouseEvent) => {
    const link = (e.target as Element).closest('a');
    if (!link) return;
    // Or the router would take it for a screen.
    e.preventDefault();
    const to = targetOf(link.getAttribute('href') ?? '');
    if (to) onOpen(to);
  };
  return (
    <div
      className="guide ct-answer"
      lang={language === 'auto' ? undefined : language}
      onClick={follow}
      dangerouslySetInnerHTML={html}
    />
  );
}

function CopyButton({ text, onError }: { text: string; onError: (message: string) => void }) {
  const [copied, setCopied] = useState(0);
  const copy = () =>
    navigator.clipboard.writeText(text).then(
      () => {
        setCopied((n) => n + 1);
        window.setTimeout(() => setCopied((n) => n - 1), 1500);
      },
      () => onError('It could not be copied.'),
    );
  return (
    <button type="button" className="rt-linkbtn" onClick={() => void copy()}>
      {copied > 0 ? 'copied' : 'copy'}
    </button>
  );
}

type QuestionProps = {
  text: string;
  context: string | null;
  parts: Parts;
  onOpen: (to: Target) => void;
  /** It comes while the chat is shown. */
  fresh: boolean;
  children?: ReactNode;
};

function Question({ text, context, parts, onOpen, fresh, children }: QuestionProps) {
  // Decided when it appears. The question on its way and the saved one are
  // one element, so nothing is cut short when it is saved.
  const [rises] = useState(fresh);
  const { focus, quote } = useMemo(() => readContext(context), [context]);
  const place = placeOf(focus);
  return (
    <div className={`ct-msg ct-msg--user${rises ? ' is-fresh' : ''}`}>
      <div className="ct-bubble">
        {place && hasTarget(place, parts) ? (
          <button type="button" className="ct-about" title="Show it" onClick={() => onOpen(place)}>
            {focusLabel(focus)}
          </button>
        ) : (
          <span className="ct-about">{focusLabel(focus)}</span>
        )}
        {quote && <blockquote className="ct-quote">{quote}</blockquote>}
        <p className="ct-text">{text}</p>
      </div>
      {children && <div className="ct-do">{children}</div>}
    </div>
  );
}

type ReplyProps = {
  packId: string;
  /** Once it is saved. */
  message: ChatMessage | null;
  live: LiveChat | null;
  language: string;
  parts: Parts;
  onOpen: (to: Target) => void;
  onError: (message: string) => void;
  fresh: boolean;
};

/** An answer: being waited for, being written, or saved. One element all along. */
function Reply({ packId, message, live, language, parts, onOpen, onError, fresh }: ReplyProps) {
  const [rises] = useState(fresh);
  const text = message ? message.text : (live?.text ?? '');
  const pieces = useMemo(() => splitAnswer(text), [text]);
  return (
    <div className={`ct-msg${rises ? ' is-fresh' : ''}`}>
      {/* By their place: each stays one element while it is written. */}
      {pieces.map((piece, i) =>
        piece.kind === 'text' ? (
          <Answer key={i} text={piece.text} language={language} parts={parts} onOpen={onOpen} />
        ) : (
          <FileCard key={i} file={piece} packId={packId} language={language} ready={message !== null} />
        ),
      )}
      <Presence when={!message && { step: live?.step, text, since: live?.startedAt }} motion="fold">
        {(now) => (
          <p className="ct-step">
            <span className="run-dot is-live" aria-hidden="true" />
            <span role="status">{now.step || (now.text ? 'Writing' : 'Thinking')}</span>
            {now.since !== undefined && <Elapsed since={now.since} />}
          </p>
        )}
      </Presence>
      {message?.status === 'stopped' && <p className="ct-note">You stopped this answer.</p>}
      {message?.error && (
        <div className="rt-note rt-note--err ct-problem">
          {message.error}
          {message.waitUntil !== null && ` It resets at ${formatTime(message.waitUntil)}.`}
        </div>
      )}
      {message?.text && (
        <div className="ct-do">
          <CopyButton text={message.text} onError={onError} />
          {message.model && <span className="ct-model">{message.model}</span>}
        </div>
      )}
    </div>
  );
}

type Props = {
  packId: string;
  chat: Chat;
  language: string;
  parts: Parts;
  onOpen: (to: Target) => void;
  onEdit: (message: ChatMessage) => void;
  onAgain: (message: ChatMessage) => void;
  /** Instead of messages, in a new chat. */
  empty: ReactNode;
};

export function Thread({ packId, chat, language, parts, onOpen, onEdit, onAgain, empty }: Props) {
  const { chatId, messages, live, asking, shows } = chat;
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const [away, setAway] = useState(false);
  const idle = !live && !asking;
  const replace = asking?.replace ?? null;
  // A question asked again takes the place of what it replaces at once.
  const before = replace === null ? messages : messages.filter((m) => m.id < replace);
  const lastQuestion = before.findLast((m) => m.role === 'user');
  /** Cut off before any answer was saved, as when Prep ended. */
  const unanswered = idle && before.at(-1)?.role === 'user';

  /** It is among the messages already, a moment before `asking` is over. */
  const saved = asking !== null && before.length > asking.after;
  const toEnd = () => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  };
  // Another chat or a new question: to its end, wherever this one was.
  useLayoutEffect(() => {
    atEnd.current = true;
    setAway(false);
    toEnd();
  }, [chatId, asking]);
  useLayoutEffect(() => {
    if (atEnd.current) toEnd();
  }, [messages, live?.text, live?.step]);

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_END;
    setAway(!atEnd.current);
  };

  // What folds in or out below the last line moves it too.
  const content = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!content.current) return;
    const watch = new ResizeObserver(() => atEnd.current && toEnd());
    watch.observe(content.current);
    return () => watch.disconnect();
  }, [shows]);

  // Only what comes after the chat is shown rises in.
  const [settled, setSettled] = useState(-1);
  useEffect(() => setSettled(shows), [shows]);
  const fresh = settled === shows;

  const reply = { packId, language, parts, onOpen, onError: chat.setError, fresh };
  const all: (ChatMessage | typeof WAITING)[] = [...before];
  if (asking && !saved) all.push({ ...NEW_QUESTION, text: asking.text, context: asking.context });
  const end = all.at(-1);
  if (!idle && end && end !== WAITING && end.role === 'user') all.push(WAITING);
  const isEmpty = before.length === 0 && idle;
  return (
    <div className="ct-main">
      <div ref={box} className="ct-thread" tabIndex={0} role="region" aria-label="Messages" onScroll={onScroll}>
        <div key={shows} ref={content} className="ct-zoom">
          {isEmpty && empty}
          {/* One list, by their place: what is on its way becomes what is
              saved, and stays the same element. */}
          {all.map((m, i) =>
            m === WAITING ? (
              <Reply key={i} message={null} live={live} {...reply} />
            ) : m.role === 'user' ? (
              <Question key={i} text={m.text} context={m.context} parts={parts} onOpen={onOpen} fresh={fresh}>
                {idle && (
                  <>
                    <button type="button" className="rt-linkbtn" onClick={() => onEdit(m)}>
                      edit
                    </button>
                    {m === lastQuestion && (
                      <button type="button" className="rt-linkbtn" onClick={() => onAgain(m)}>
                        {unanswered ? 'ask again' : 'new answer'}
                      </button>
                    )}
                  </>
                )}
              </Question>
            ) : (
              <Reply key={i} message={m} live={null} {...reply} />
            ),
          )}
          {unanswered && <p className="ct-note">This question was not answered.</p>}
        </div>
      </div>
      <Presence when={away} motion="pop" className="ct-latest">
        <button
          type="button"
          className="rt-btn rt-btn--sm"
          onClick={() => {
            atEnd.current = true;
            setAway(false);
            toEnd();
          }}
        >
          to the latest ↓
        </button>
      </Presence>
    </div>
  );
}
