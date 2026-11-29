-- 2: the queue of runs (src-tauri/src/runs.rs).
--
-- runs.kind is also 'continue': a user goes on with a run that stopped early.
-- runs.status: queued, running, waiting (for the usage limit), checking (the
-- pack check is next), done, failed, cancelled, interrupted (Prep ended).
-- runs.session_id is set once the run has done something worth resuming.

ALTER TABLE runs ADD COLUMN queued_at TEXT;
-- The repair round Prep started by itself, from 1. 0: a user started the run.
ALTER TABLE runs ADD COLUMN round INTEGER NOT NULL DEFAULT 0;
-- Unix time at which a waiting run goes on.
ALTER TABLE runs ADD COLUMN wait_until INTEGER;
