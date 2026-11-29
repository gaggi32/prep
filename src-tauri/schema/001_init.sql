-- 1: packs, the runs that make them, every checked answer, unfinished answers.
-- Shipped steps are never edited; add 002_*.sql and list it in db.rs
-- (MIGRATIONS) and src/lib/store/testDb.ts.
--
-- A pack's content is its folder; `packs` is the list of them, kept in step
-- by Rust. Rust alone writes packs and runs (db.rs UI_WRITES): dir_name,
-- session_id and log_dir decide which folders it opens.

CREATE TABLE packs (
  id             TEXT PRIMARY KEY NOT NULL,  -- as in the folder's pack.json
  slug           TEXT NOT NULL,
  dir_name       TEXT NOT NULL UNIQUE,       -- one folder name inside the packs folder
  title          TEXT NOT NULL,
  subject        TEXT NOT NULL DEFAULT '',
  language       TEXT NOT NULL,              -- BCP 47, or 'auto'
  terms_language TEXT,
  exam_date      TEXT,                       -- YYYY-MM-DD
  status         TEXT NOT NULL,
  session_id     TEXT,                       -- the Claude session repair and revise resume
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  last_opened_at TEXT
);

CREATE TABLE runs (
  id            TEXT PRIMARY KEY NOT NULL,
  pack_id       TEXT NOT NULL REFERENCES packs(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,               -- generate, repair, revise
  status        TEXT NOT NULL,
  session_id    TEXT,
  model         TEXT,
  started_at    TEXT,
  finished_at   TEXT,
  duration_ms   INTEGER,
  num_turns     INTEGER,
  input_tokens  INTEGER,
  output_tokens INTEGER,
  cost_usd      REAL,
  error         TEXT,
  log_dir       TEXT
);
CREATE INDEX runs_pack ON runs(pack_id);

-- One row per checked slot (src/lib/pack/grade.ts). The latest row of a slot
-- counts for the score, all of them are its history.
CREATE TABLE attempts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  pack_id     TEXT NOT NULL REFERENCES packs(id) ON DELETE CASCADE,
  exercise_id TEXT NOT NULL,
  slot        TEXT NOT NULL,
  correct     INTEGER NOT NULL,              -- the points it got: 0 or 1, an open question 0 to 2
  answer      TEXT NOT NULL,
  at          TEXT NOT NULL
);
CREATE INDEX attempts_slot ON attempts(pack_id, exercise_id, slot, id);

-- Answers filled in but not checked yet, one row per exercise.
CREATE TABLE practice (
  pack_id     TEXT NOT NULL REFERENCES packs(id) ON DELETE CASCADE,
  exercise_id TEXT NOT NULL,
  state_json  TEXT NOT NULL,
  PRIMARY KEY (pack_id, exercise_id)
);
