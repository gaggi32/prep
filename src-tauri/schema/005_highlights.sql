-- 5: passages of a study guide the student highlighted.
--
-- The UI writes these (db.rs, UI_WRITES): nothing in them names a file or
-- reaches a command line.

CREATE TABLE highlights (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  pack_id     TEXT NOT NULL REFERENCES packs(id) ON DELETE CASCADE,
  color       TEXT NOT NULL,                 -- COLORS in src/lib/store/highlights.ts
  anchor_json TEXT NOT NULL,                 -- Anchor in src/lib/highlight/anchor.ts
  at          TEXT NOT NULL
);
CREATE INDEX highlights_pack ON highlights(pack_id, id);
