-- 3: Claude's task list, kept with the session it belongs to.
--
-- A resumed session goes on with its tasks by their ids and doesn't name them
-- again. JSON, as progress.rs Task; NULL until the run's list changes. It is
-- here and not in the run's folder, which can be deleted with the logs.

ALTER TABLE runs ADD COLUMN tasks TEXT;
