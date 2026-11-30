-- What the browser extension sent (docs/EXTENSION.md). Rust alone writes these.

-- The browsers that may send. Only a hash of each one's secret is kept.
CREATE TABLE pairings (
  id TEXT PRIMARY KEY,
  extension TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  at INTEGER NOT NULL,
  -- Of the extension when it last connected, and when that was.
  version TEXT,
  seen_at INTEGER,
  -- When its test file last arrived: only then it counts as connected.
  tested_at INTEGER
);

-- Web imports. The file is imports/files/<id>/<name> in the app's data folder.
CREATE TABLE imports (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  source_title TEXT NOT NULL,
  source_url TEXT NOT NULL,
  at INTEGER NOT NULL
);

-- Finished transfers, so one sent again adds nothing, also when its import
-- was deleted since. Kept for a while only.
CREATE TABLE import_transfers (
  id TEXT PRIMARY KEY,
  pairing_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  at INTEGER NOT NULL
);
