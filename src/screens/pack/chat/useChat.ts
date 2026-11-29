// A pack's chats: the list, the one shown, and the answers being written.
// Answers go on in Rust whatever is on the screen, so everything here can be
// read again at any time: from the database, and what is still being written
// from liveChats().

import { listen } from '@tauri-apps/api/event';
import { useCallback, useEffect, useRef, useState } from 'react';

import { askChat, deleteChat, liveChats, renameChat, stopChat, type ChatQuestion, type LiveChat } from '@/lib/app/native';
import { chatMessages, listChats, type ChatMessage, type ChatRow } from '@/lib/store/chats';
import { asApiError } from '@/lib/store/errors';

type Update = { chatId: string; live: LiveChat | null };
/** A question on its way to Rust. */
type Asking = { text: string; context: string; replace: number | null };
/** `after`: how many messages of its chat come before it. */
type OnItsWay = Asking & { after: number };

/** Makes the texts for Claude, from the messages before the question. */
export type MakeTexts = (history: ChatMessage[]) => Promise<Pick<ChatQuestion, 'prompt' | 'freshPrompt' | 'system'>>;

export type Chat = {
  chats: ChatRow[];
  /** null for a new one. */
  chatId: string | null;
  messages: ChatMessage[];
  /** The answer being written in the chat shown. */
  live: LiveChat | null;
  asking: OnItsWay | null;
  /** The chats with an answer being written. */
  busy: ReadonlySet<string>;
  /** An answer came that was not seen yet. */
  unread: boolean;
  error: string | null;
  setError: (error: string | null) => void;
  open: (id: string | null) => void;
  /** Goes up when another chat is shown, but not when a new one gets its first question. */
  shows: number;
  /** Resolves to whether it was asked. */
  ask: (asking: Asking, texts: MakeTexts) => Promise<boolean>;
  stop: () => void;
  rename: (id: string, title: string) => void;
  remove: (id: string) => void;
};

export function useChat(packId: string, visible: boolean): Chat {
  const [chats, setChats] = useState<ChatRow[]>([]);
  const [chatId, setChatId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [lives, setLives] = useState<ReadonlyMap<string, LiveChat>>(new Map());
  const [asking, setAsking] = useState<OnItsWay | null>(null);
  const [unread, setUnread] = useState(false);
  const [shows, setShows] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /** What is shown, for what comes back later. */
  const shown = useRef<string | null>(null);
  /** Only the newest read counts. */
  const reads = useRef(0);
  const seen = useRef(visible);
  seen.current = visible;

  useEffect(() => {
    if (visible) setUnread(false);
  }, [visible]);

  /** Reads a chat; `also` happens in the same step as showing it. */
  const show = useCallback(
    async (id: string | null, also?: () => void) => {
      shown.current = id;
      const read = ++reads.current;
      try {
        const [list, found] = await Promise.all([listChats(packId), id ? chatMessages(id) : []]);
        if (read === reads.current) {
          setChats(list);
          setChatId(id);
          setMessages(found);
        }
      } catch (err) {
        if (read === reads.current) setError(asApiError(err, 'The chat can’t be read.').message);
      }
      also?.();
    },
    [packId],
  );

  const another = useCallback(() => setShows((n) => n + 1), []);

  // Goes on with the chat used last.
  useEffect(() => {
    let current = true;
    const started = reads.current;
    listChats(packId)
      // Unless something was asked or opened meanwhile.
      .then((list) => (current && reads.current === started ? show(list[0]?.id ?? null, another) : undefined))
      .catch((err) => current && setError(asApiError(err, 'The chats can’t be read.').message));
    return () => {
      current = false;
      reads.current++;
    };
  }, [packId, show, another]);

  useEffect(() => {
    let current = true;
    /** Chats with news: newer than the answer of liveChats(). */
    const heard = new Set<string>();
    const mine = new Set<string>();
    const set = (live: LiveChat) => {
      if (live.packId !== packId) return;
      mine.add(live.chatId);
      setLives((all) => new Map(all).set(live.chatId, live));
    };
    const off = listen<Update>('chat-progress', ({ payload: { chatId: id, live } }) => {
      if (!current) return;
      heard.add(id);
      if (live) return set(live);
      if (mine.delete(id) && !seen.current) setUnread(true);
      const gone = () => {
        // Asked again already.
        if (!current || mine.has(id)) return;
        setLives((all) => {
          const rest = new Map(all);
          rest.delete(id);
          return rest;
        });
      };
      // Together, so the answer is never there twice, nor gone for a moment.
      if (id === shown.current) void show(id, gone);
      else gone();
    });
    void off
      .then(liveChats)
      .then((all) => current && all.filter((l) => !heard.has(l.chatId)).forEach(set))
      .catch(() => {});
    return () => {
      current = false;
      void off.then((f) => f()).catch(() => {});
    };
  }, [packId, show]);

  const open = useCallback(
    (id: string | null) => {
      setError(null);
      void show(id, another);
    },
    [show, another],
  );

  async function ask(question: Asking, texts: MakeTexts): Promise<boolean> {
    const from = shown.current;
    const { text, context, replace } = question;
    const history = replace === null ? messages : messages.filter((m) => m.id < replace);
    setError(null);
    setAsking({ ...question, after: history.length });
    try {
      const made = await texts(history);
      const id = await askChat({ packId, chatId: from, replace, text, context, ...made });
      // Unless another chat was opened meanwhile.
      if (shown.current === from) await show(id);
      return true;
    } catch (err) {
      setError(asApiError(err, 'Claude could not be asked.').message);
      return false;
    } finally {
      setAsking(null);
    }
  }

  const perform = (action: Promise<void>) => {
    setError(null);
    action.catch((err) => setError(asApiError(err).message));
  };

  return {
    chats,
    chatId,
    messages,
    live: (chatId && lives.get(chatId)) || null,
    asking,
    shows,
    busy: new Set(lives.keys()),
    unread,
    error,
    setError,
    open,
    ask,
    stop: () => {
      if (chatId) perform(stopChat(chatId));
    },
    rename: (id, title) => perform(renameChat(id, title).then(() => show(shown.current))),
    remove: (id) => perform(deleteChat(id).then(() => (shown.current === id ? show(null, another) : show(shown.current)))),
  };
}
