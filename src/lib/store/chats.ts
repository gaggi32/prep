// The chats about a pack. Rust writes them (src-tauri/src/chat.rs); the UI
// only reads them.

import { db } from './db';

export type ChatRow = {
  id: string;
  title: string;
  /** As Rust writes times. */
  updatedAt: string;
};

export type ChatMessage = {
  id: number;
  role: 'user' | 'assistant';
  text: string;
  /** What a question is about: readContext (lib/chat/context.ts). */
  context: string | null;
  /** How an answer ended; what there is of it is in `text`. */
  status: 'done' | 'stopped' | 'failed';
  error: string | null;
  /** Unix time at which the usage limit is over. */
  waitUntil: number | null;
  model: string | null;
};

/** A pack's chats, the one used last first. */
export function listChats(packId: string): Promise<ChatRow[]> {
  return db().select<ChatRow>(
    'SELECT id, title, updated_at AS updatedAt FROM chats WHERE pack_id = ? ORDER BY updated_at DESC, rowid DESC',
    [packId],
  );
}

export function chatMessages(chatId: string): Promise<ChatMessage[]> {
  return db().select<ChatMessage>(
    `SELECT id, role, text, context, status, error, wait_until AS waitUntil, model
       FROM chat_messages WHERE chat_id = ? ORDER BY id`,
    [chatId],
  );
}
