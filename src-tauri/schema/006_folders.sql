-- 6: the library's folders, and which pack is in which.
--
-- Only how the library is arranged: a pack's own folder on disk stays where it
-- is. So the UI writes these (db.rs, UI_WRITES). A folder can be empty; when
-- it is removed its packs stay, in no folder.

CREATE TABLE folders (
  id   INTEGER PRIMARY KEY AUTOINCREMENT,    -- never used twice: it is in links
  name TEXT NOT NULL
);

CREATE TABLE filed (
  pack_id   TEXT PRIMARY KEY NOT NULL REFERENCES packs(id) ON DELETE CASCADE,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE
);
CREATE INDEX filed_folder ON filed(folder_id);
