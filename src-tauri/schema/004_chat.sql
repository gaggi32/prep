-- 4: conversations with Claude about a pack (src-tauri/src/chat.rs).
--
-- Rust alone writes these: session_id ends up on Claude Code's command line.
-- The messages are the conversation. The session only saves reading them
-- again, so it can be NULL at any time: while a question is being answered
-- (Prep may end in the middle), and after an answer that was stopped, failed
-- or asked for again.

CREATE TABLE chats (
  id         TEXT PRIMARY KEY NOT NULL,
  pack_id    TEXT NOT NULL REFERENCES packs(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX chats_pack ON chats(pack_id, updated_at);

-- A question without an answer after it was cut off.
CREATE TABLE chat_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  role       TEXT NOT NULL,                  -- user, assistant
  text       TEXT NOT NULL,
  context    TEXT,                           -- what a question is about: JSON, src/lib/chat/context.ts
  status     TEXT NOT NULL,                  -- done, stopped, failed
  error      TEXT,
  wait_until INTEGER,                        -- Unix time at which the usage limit is over
  model      TEXT,                           -- who answered
  at         TEXT NOT NULL
);
CREATE INDEX chat_messages_chat ON chat_messages(chat_id, id);
