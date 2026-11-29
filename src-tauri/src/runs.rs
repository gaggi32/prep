//! The queue of runs (docs/RUNNER.md §4 and §6): rows in `runs`, and a folder
//! for each with its texts and its log. runner.rs does what it says.
//!
//! A run goes queued → running → checking → done. "checking" means Claude is
//! finished and the main window still has to check the pack. It keeps its
//! place until then, so a repair comes before the next pack, and a check that
//! Prep's end cut off is done at the next start.
//!
//! As in packs.rs, the caller holds `AppState::packs_lock` for everything that
//! changes something.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use uuid::Uuid;

use crate::packs::{self, locked, now, sql};
use crate::progress::{Numbers, Task};

pub const GENERATE: &str = "generate";
pub const REPAIR: &str = "repair";
pub const REVISE: &str = "revise";
/// What a user may start. RUN_KINDS in src/lib/store/runs.ts.
pub const KINDS: &[&str] = &["generate", "repair", "revise", "continue"];

// Also "queued", "running", "done", "interrupted" and "undone", which only the
// SQL here sets.
pub const WAITING: &str = "waiting";
pub const CHECKING: &str = "checking";
pub const FAILED: &str = "failed";
pub const CANCELLED: &str = "cancelled";

/// Not over yet. ACTIVE in src/lib/store/runs.ts.
const ACTIVE: &str = "('queued', 'running', 'waiting', 'checking')";

/// How many finished runs keep their log.
pub const LOGS_KEPT: usize = 30;

// ---- a run's folder --------------------------------------------------------------

/// What Prep says to Claude, from src/lib/runner/prompts.ts.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Texts {
    pub prompt: String,
    /// Instead of `prompt`, for a run that goes on after the usage limit.
    pub continue_prompt: String,
    pub append_system_prompt: String,
}

const MAX_TEXT: usize = 200_000;

pub const SYSTEM_FILE: &str = "system.txt";
const PROMPT_FILE: &str = "prompt.txt";
const CONTINUE_FILE: &str = "continue.txt";

impl Texts {
    fn check(&self) -> Result<(), String> {
        let fine = |text: &String| !text.trim().is_empty() && text.len() <= MAX_TEXT;
        if [&self.prompt, &self.continue_prompt, &self.append_system_prompt].into_iter().all(fine) {
            Ok(())
        } else {
            Err("The text for Claude is empty or too long.".into())
        }
    }

    fn write(&self, dir: &Path) -> Result<(), String> {
        let files = [
            (PROMPT_FILE, &self.prompt),
            (CONTINUE_FILE, &self.continue_prompt),
            (SYSTEM_FILE, &self.append_system_prompt),
        ];
        fs::create_dir_all(dir)
            .and_then(|()| files.iter().try_for_each(|(name, text)| fs::write(dir.join(name), text)))
            .map_err(|e| format!("Could not write to {}: {e}", dir.display()))
    }
}

/// What to say on stdin.
pub fn read_prompt(dir: &Path, go_on: bool) -> Result<String, String> {
    fs::read_to_string(dir.join(if go_on { CONTINUE_FILE } else { PROMPT_FILE }))
        .map_err(|e| format!("This run's text for Claude can't be read: {e}"))
}

/// The folder of run `id`. Rust made the id, so it is a plain name.
pub fn folder(logs: &Path, id: &str) -> PathBuf {
    logs.join(id)
}

// ---- adding and choosing -----------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub struct Run {
    pub id: String,
    pub pack_id: String,
    pub title: String,
    pub kind: String,
    pub round: u32,
    /// The run's own session, once it has done something.
    pub session_id: Option<String>,
    /// The pack's, from the run before.
    pub pack_session: Option<String>,
    /// [`packs::NEW`] until the pack has been made once.
    pub pack_status: String,
}

fn insert(conn: &Connection, id: &str, pack_id: &str, kind: &str, round: u32, now: &str) -> Result<(), String> {
    sql(conn.execute(
        "INSERT INTO runs (id, pack_id, kind, status, round, queued_at, log_dir)
         VALUES (?1, ?2, ?3, 'queued', ?4, ?5, ?1)",
        params![id, pack_id, kind, round, now],
    ))?;
    Ok(())
}

/// Refuse when a pack has a run that is not over.
pub fn refuse_while_active(conn: &Mutex<Connection>, pack_id: &str) -> Result<(), String> {
    if is_active(conn, Some(pack_id), ACTIVE)? {
        return Err("Prep is already working on this pack.".into());
    }
    Ok(())
}

/// Whether [`add`] would take this.
pub fn may_add(conn: &Mutex<Connection>, root: &Path, pack_id: &str, kind: &str, texts: &Texts) -> Result<(), String> {
    if !KINDS.contains(&kind) {
        return Err("Prep doesn't know that kind of run.".into());
    }
    texts.check()?;
    packs::pack_dir(conn, root, pack_id)?;
    refuse_while_active(conn, pack_id)
}

/// Queue a run a user asked for. Returns its id. For a change to a pack that
/// has been made, see history.rs.
pub fn add(conn: &Mutex<Connection>, root: &Path, logs: &Path, pack_id: &str, kind: &str, texts: &Texts) -> Result<String, String> {
    may_add(conn, root, pack_id, kind, texts)?;
    let id = Uuid::new_v4().to_string();
    texts.write(&folder(logs, &id))?;
    let now = now(conn)?;
    insert(&*locked(conn)?, &id, pack_id, kind, 0, &now)?;
    Ok(id)
}

fn is_active(conn: &Mutex<Connection>, pack_id: Option<&str>, statuses: &str) -> Result<bool, String> {
    sql(locked(conn)?.query_row(
        &format!("SELECT EXISTS (SELECT 1 FROM runs WHERE status IN {statuses} AND (?1 IS NULL OR pack_id = ?1))"),
        [pack_id],
        |r| r.get(0),
    ))
}

/// Refuse to touch a folder Claude is working in: one pack's, or any.
pub fn refuse_while_running(conn: &Mutex<Connection>, pack_id: Option<&str>) -> Result<(), String> {
    if is_active(conn, pack_id, "('running')")? {
        return Err(match pack_id {
            Some(_) => "Claude is working on this pack. Cancel that first, or wait until it is done.".into(),
            None => "Claude is making a pack. Cancel that first, or wait until it is done.".into(),
        });
    }
    Ok(())
}

fn find(conn: &Connection, filter: &str, id: Option<&str>) -> Result<Option<(Run, String, Option<i64>)>, String> {
    let query = format!(
        "SELECT r.id, r.pack_id, p.title, r.kind, r.round, r.session_id, p.session_id, p.status,
                r.status, r.wait_until
           FROM runs r JOIN packs p ON p.id = r.pack_id WHERE {filter}"
    );
    sql(conn
        .query_row(&query, rusqlite::params_from_iter(id), |r| {
            let run = Run {
                id: r.get(0)?,
                pack_id: r.get(1)?,
                title: r.get(2)?,
                kind: r.get(3)?,
                round: r.get(4)?,
                session_id: r.get(5)?,
                pack_session: r.get(6)?,
                pack_status: r.get(7)?,
            };
            Ok((run, r.get(8)?, r.get(9)?))
        })
        .optional())
}

/// The run to start now, if any. One at a time, and none while another waits
/// for the usage limit: that one is the same for all. `unix` is the time.
pub fn next(conn: &Mutex<Connection>, unix: i64) -> Result<Option<Run>, String> {
    if is_active(conn, None, "('running', 'checking')")? {
        return Ok(None);
    }
    let found = find(
        &*locked(conn)?,
        "r.status IN ('queued', 'waiting')
         ORDER BY r.status = 'waiting' DESC, r.round > 0 DESC, r.queued_at, r.rowid LIMIT 1",
        None,
    )?;
    Ok(found.and_then(|(run, _, until)| until.map_or(true, |t| t <= unix).then_some(run)))
}

// ---- what happens to a run -----------------------------------------------------------

pub fn begin(conn: &Mutex<Connection>, id: &str, model: &str) -> Result<(), String> {
    let now = now(conn)?;
    sql(locked(conn)?.execute(
        "UPDATE runs SET status = 'running', model = ?2, started_at = ?3, finished_at = NULL,
                         wait_until = NULL, error = NULL
          WHERE id = ?1",
        params![id, model, now],
    ))?;
    Ok(())
}

pub fn set_model(conn: &Mutex<Connection>, id: &str, model: &str) -> Result<(), String> {
    sql(locked(conn)?.execute("UPDATE runs SET model = ?2 WHERE id = ?1", [id, model]))?;
    Ok(())
}

/// The run has done something in this session: from now on, this is the one
/// to resume, for the run and for the pack. Tasks belong to a session, so the
/// run's go when it is another one.
pub fn keep_session(conn: &Mutex<Connection>, root: &Path, run: &Run, session: &str) -> Result<(), String> {
    sql(locked(conn)?.execute(
        "UPDATE runs SET tasks = CASE WHEN session_id = ?2 THEN tasks END, session_id = ?2 WHERE id = ?1",
        [run.id.as_str(), session],
    ))?;
    packs::update(conn, root, &run.pack_id, |pack| {
        pack.session_id = Some(session.to_owned());
        Ok(())
    })
}

/// Keep the run's checklist, for the next run in its session.
pub fn keep_tasks(conn: &Mutex<Connection>, id: &str, tasks: &[Task]) -> Result<(), String> {
    let json = serde_json::to_string(tasks).map_err(|e| e.to_string())?;
    sql(locked(conn)?.execute("UPDATE runs SET tasks = ?2 WHERE id = ?1", [id, json.as_str()]))?;
    Ok(())
}

/// The checklist of a pack's session, as the last run that changed it left it.
pub fn session_tasks(conn: &Mutex<Connection>, pack_id: &str, session: &str) -> Result<Vec<Task>, String> {
    let json: Option<String> = sql(locked(conn)?
        .query_row(
            "SELECT tasks FROM runs WHERE pack_id = ?1 AND session_id = ?2 AND tasks IS NOT NULL
              ORDER BY rowid DESC LIMIT 1",
            [pack_id, session],
            |r| r.get(0),
        )
        .optional())?;
    // One that can't be read only costs the checklist.
    Ok(json.and_then(|j| serde_json::from_str(&j).ok()).unwrap_or_default())
}

/// How a run ended. `wait_until` is for [`WAITING`]. The numbers add up over
/// the parts of a run the usage limit cut in two.
pub fn end(
    conn: &Mutex<Connection>,
    id: &str,
    status: &str,
    error: Option<&str>,
    wait_until: Option<i64>,
    n: &Numbers,
) -> Result<(), String> {
    let now = now(conn)?;
    sql(locked(conn)?.execute(
        "UPDATE runs SET status = ?2, error = ?3, wait_until = ?4, finished_at = ?5,
           duration_ms   = CASE WHEN ?6 IS NULL THEN duration_ms ELSE COALESCE(duration_ms, 0) + ?6 END,
           num_turns     = CASE WHEN ?7 IS NULL THEN num_turns ELSE COALESCE(num_turns, 0) + ?7 END,
           input_tokens  = CASE WHEN ?8 IS NULL THEN input_tokens ELSE COALESCE(input_tokens, 0) + ?8 END,
           output_tokens = CASE WHEN ?9 IS NULL THEN output_tokens ELSE COALESCE(output_tokens, 0) + ?9 END,
           cost_usd      = CASE WHEN ?10 IS NULL THEN cost_usd ELSE COALESCE(cost_usd, 0) + ?10 END
         WHERE id = ?1",
        params![id, status, error, wait_until, now, n.duration_ms, n.turns, n.input_tokens, n.output_tokens, n.cost_usd],
    ))?;
    Ok(())
}

/// Cancel a run that isn't running right now. Returns whether there was one.
pub fn cancel(conn: &Mutex<Connection>, id: &str) -> Result<bool, String> {
    let now = now(conn)?;
    let n = sql(locked(conn)?.execute(
        "UPDATE runs SET status = 'cancelled', wait_until = NULL, finished_at = ?2
          WHERE id = ?1 AND status IN ('queued', 'waiting', 'checking')",
        params![id, now],
    ))?;
    Ok(n > 0)
}

/// Cancel a pack's runs, except one Claude is doing right now, before its pack
/// is thrown away. Only a pack that was never made can be: cancelling must not
/// cost anyone a finished one.
pub fn cancel_unmade(conn: &Mutex<Connection>, pack_id: &str) -> Result<(), String> {
    let now = now(conn)?;
    let conn = locked(conn)?;
    let status: Option<String> =
        sql(conn.query_row("SELECT status FROM packs WHERE id = ?1", [pack_id], |r| r.get(0)).optional())?;
    match status.as_deref() {
        None => return Err("There is no such pack.".into()),
        Some(packs::NEW) => {}
        Some(_) => return Err("This pack has been made already. You can still delete it.".into()),
    }
    sql(conn.execute(
        "UPDATE runs SET status = 'cancelled', wait_until = NULL, finished_at = ?2
          WHERE pack_id = ?1 AND status IN ('queued', 'waiting', 'checking')",
        params![pack_id, now],
    ))?;
    Ok(())
}

/// What a pack's runs did since `at` was undone: how they ended is no news
/// any more.
pub fn mark_undone(conn: &Mutex<Connection>, pack_id: &str, at: &str) -> Result<(), String> {
    sql(locked(conn)?.execute("UPDATE runs SET status = 'undone' WHERE pack_id = ?1 AND queued_at >= ?2", [pack_id, at]))?;
    Ok(())
}

/// At start: what ran when Prep ended did not finish. (Windows ended Claude
/// with Prep.) Queued and waiting runs go on by themselves, and the main
/// window does the checks that are left.
pub fn recover(conn: &Mutex<Connection>) -> Result<(), String> {
    let now = now(conn)?;
    sql(locked(conn)?.execute(
        "UPDATE runs SET status = 'interrupted', finished_at = ?1 WHERE status = 'running'",
        [now],
    ))?;
    Ok(())
}

// ---- after the check -------------------------------------------------------------------

/// What the main window's check of a finished run found.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Report {
    pub errors: Vec<String>,
    pub warnings: Vec<String>,
    /// For a repair run, when there are errors to repair.
    pub repair: Option<Texts>,
}

/// Enough to see what is wrong; a broken file can have thousands.
const MAX_FINDINGS: usize = 200;

fn findings(list: Vec<String>) -> Vec<String> {
    list.into_iter().take(MAX_FINDINGS).map(|s| s.chars().take(1000).collect()).collect()
}

#[derive(Debug, PartialEq)]
pub enum Checked {
    Ready,
    Review,
    Repairing,
}

/// Take in the check of run `id`: the pack is ready, or a repair run follows
/// (`rounds` of them at most), or it needs a look. A repair the user asked for
/// is one run, without more after it.
pub fn finish_check(
    conn: &Mutex<Connection>,
    root: &Path,
    logs: &Path,
    id: &str,
    report: Report,
    rounds: u32,
) -> Result<(Run, Checked), String> {
    let (run, status, _) = find(&*locked(conn)?, "r.id = ?1", Some(id))?.ok_or("There is no such run.")?;
    if status != CHECKING {
        return Err("This run is not waiting for a check.".into());
    }
    let asked_for = run.kind == REPAIR && run.round == 0;
    let texts = report.repair.filter(|_| !report.errors.is_empty() && !asked_for && run.round < rounds);
    let repair = match &texts {
        Some(texts) => {
            texts.check()?;
            let next = Uuid::new_v4().to_string();
            texts.write(&folder(logs, &next))?;
            Some(next)
        }
        None => None,
    };
    let checked = match (report.errors.is_empty(), &repair) {
        (true, _) => Checked::Ready,
        (false, Some(_)) => Checked::Repairing,
        (false, None) => Checked::Review,
    };
    let now = now(conn)?;
    // First the folder, then the rows: cut off in between, it is checked again.
    packs::update(conn, root, &run.pack_id, |pack| {
        match checked {
            Checked::Ready => pack.status = packs::READY.into(),
            Checked::Review => pack.status = packs::REVIEW.into(),
            Checked::Repairing => {}
        }
        pack.updated = now.clone();
        pack.checks = serde_json::json!({
            "at": now, "errors": findings(report.errors), "warnings": findings(report.warnings),
        });
        Ok(())
    })?;
    let mut guard = locked(conn)?;
    let tx = sql(guard.transaction())?;
    sql(tx.execute("UPDATE runs SET status = 'done' WHERE id = ?1", [id]))?;
    if let Some(next) = &repair {
        insert(&tx, next, &run.pack_id, REPAIR, run.round + 1, &now)?;
    }
    sql(tx.commit())?;
    Ok((run, checked))
}

/// The check itself went wrong.
pub fn fail_check(conn: &Mutex<Connection>, id: &str, why: &str) -> Result<(), String> {
    let why: String = why.chars().take(1000).collect();
    sql(locked(conn)?.execute(
        "UPDATE runs SET status = 'failed', error = ?2 WHERE id = ?1 AND status = 'checking'",
        [id, why.as_str()],
    ))?;
    Ok(())
}

// ---- logs ----------------------------------------------------------------------------

/// What run `id` logged, or its folder when it logged nothing.
pub fn log_path(conn: &Mutex<Connection>, logs: &Path, id: &str) -> Result<PathBuf, String> {
    // Only an id Rust made: a plain name.
    let known: Option<String> =
        sql(locked(conn)?.query_row("SELECT id FROM runs WHERE id = ?1", [id], |r| r.get(0)).optional())?;
    let folder = folder(logs, &known.ok_or("There is no such run.")?);
    let log = folder.join("stream.jsonl");
    [log, folder].into_iter().find(|p| p.exists()).ok_or_else(|| "The log of this run isn't kept any more.".into())
}

/// Delete the folders of finished runs, except the newest `keep`, and those no
/// run has any more (its pack was deleted).
pub fn prune(conn: &Mutex<Connection>, logs: &Path, keep: usize) -> Result<(), String> {
    let wanted: Vec<String> = {
        let conn = locked(conn)?;
        let mut stmt = sql(conn.prepare(&format!(
            "SELECT id FROM runs WHERE status IN {ACTIVE}
             UNION ALL
             SELECT id FROM (SELECT id FROM runs WHERE status NOT IN {ACTIVE}
                             ORDER BY finished_at DESC, rowid DESC LIMIT ?1)"
        )))?;
        let ids = sql(stmt.query_map([keep as i64], |r| r.get(0)))?;
        sql(ids.collect::<rusqlite::Result<_>>())?
    };
    let Ok(entries) = fs::read_dir(logs) else { return Ok(()) };
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else { continue };
        let is_run = Uuid::try_parse(&name).is_ok() && entry.file_type().is_ok_and(|t| t.is_dir());
        if is_run && !wanted.contains(&name) && fs::remove_dir_all(entry.path()).is_ok() {
            sql(locked(conn)?.execute("UPDATE runs SET log_dir = NULL WHERE id = ?1", [&name]))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::packs::tests::with_pack;

    const QUEUED: &str = "queued";
    const DONE: &str = "done";
    const INTERRUPTED: &str = "interrupted";
    const SESSION: &str = "4d723402-db5e-4899-9a97-77f52d9828df";

    fn texts() -> Texts {
        Texts { prompt: "Mach «es»".into(), continue_prompt: "Weiter".into(), append_system_prompt: "Deutsch".into() }
    }

    /// A pack and a folder for logs.
    fn with_runs(test: impl FnOnce(&Mutex<Connection>, &Path, &Path, &str)) {
        with_pack(|conn, root, pack| {
            let logs = root.parent().unwrap().join("runs");
            test(conn, root, &logs, pack);
        });
    }

    fn field(conn: &Mutex<Connection>, table: &str, id: &str, column: &str) -> Option<String> {
        let query = format!("SELECT CAST({column} AS TEXT) FROM {table} WHERE id = ?1");
        conn.lock().unwrap().query_row(&query, [id], |r| r.get(0)).unwrap()
    }

    fn status(conn: &Mutex<Connection>, id: &str) -> String {
        field(conn, "runs", id, "status").unwrap()
    }

    fn report(errors: &[&str], repair: bool) -> Report {
        Report {
            errors: errors.iter().map(|e| e.to_string()).collect(),
            warnings: vec!["w".into()],
            repair: repair.then(texts),
        }
    }

    /// Claude finished run `id`.
    fn finished(conn: &Mutex<Connection>, id: &str) {
        begin(conn, id, "opus").unwrap();
        end(conn, id, CHECKING, None, None, &Numbers::default()).unwrap();
    }

    #[test]
    fn a_run_is_queued_once_with_its_texts() {
        with_runs(|conn, root, logs, pack| {
            let id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            let dir = folder(logs, &id);
            assert_eq!(read_prompt(&dir, false).unwrap(), "Mach «es»");
            assert_eq!(read_prompt(&dir, true).unwrap(), "Weiter");
            assert_eq!(fs::read_to_string(dir.join(SYSTEM_FILE)).unwrap(), "Deutsch");
            let run = next(conn, 0).unwrap().unwrap();
            assert_eq!((run.id.as_str(), run.title.as_str(), run.session_id), (id.as_str(), "Recht", None));

            assert!(add(conn, root, logs, pack, GENERATE, &texts()).unwrap_err().contains("already"));
            assert!(cancel(conn, &id).unwrap());
            assert!(!cancel(conn, &id).unwrap());
            assert_eq!(next(conn, 0).unwrap(), None);
            assert!(add(conn, root, logs, pack, "continue", &texts()).is_ok());
        });
    }

    #[test]
    fn what_cannot_run_is_refused() {
        with_runs(|conn, root, logs, pack| {
            assert!(add(conn, root, logs, "../x", GENERATE, &texts()).is_err());
            assert!(add(conn, root, logs, pack, "--bare", &texts()).is_err());
            assert!(add(conn, root, logs, pack, GENERATE, &Texts { prompt: " ".into(), ..texts() }).is_err());
            let long = Texts { append_system_prompt: "x".repeat(MAX_TEXT + 1), ..texts() };
            assert!(add(conn, root, logs, pack, GENERATE, &long).is_err());
            assert!(!logs.exists());
        });
    }

    #[test]
    fn one_run_at_a_time_and_its_pack_is_left_alone() {
        with_runs(|conn, root, logs, pack| {
            refuse_while_running(conn, None).unwrap();
            let id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            refuse_while_running(conn, Some(pack)).unwrap();
            begin(conn, &id, "opus").unwrap();
            assert_eq!(next(conn, 0).unwrap(), None);
            assert!(refuse_while_running(conn, Some(pack)).is_err());
            assert!(refuse_while_running(conn, None).is_err());
            refuse_while_running(conn, Some("another")).unwrap();
            // Only the runner can stop a running one.
            assert!(!cancel(conn, &id).unwrap());
            recover(conn).unwrap();
            assert_eq!(status(conn, &id), INTERRUPTED);
            refuse_while_running(conn, None).unwrap();
        });
    }

    #[test]
    fn the_usage_limit_holds_the_whole_queue() {
        with_runs(|conn, root, logs, pack| {
            let id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            begin(conn, &id, "opus").unwrap();
            let run = Run { id: id.clone(), ..next_like(conn, &id) };
            keep_session(conn, root, &run, SESSION).unwrap();
            let part = Numbers { turns: Some(5), cost_usd: Some(1.5), ..Numbers::default() };
            end(conn, &id, WAITING, None, Some(1000), &part).unwrap();
            // Another run, older than the waiting one.
            conn.lock()
                .unwrap()
                .execute(
                    "INSERT INTO runs (id, pack_id, kind, status, queued_at) VALUES ('old', ?1, 'repair', 'queued', '2000')",
                    [pack],
                )
                .unwrap();
            recover(conn).unwrap();
            assert_eq!(next(conn, 999).unwrap(), None);
            let run = next(conn, 1000).unwrap().unwrap();
            assert_eq!((run.id.as_str(), run.session_id.as_deref()), (id.as_str(), Some(SESSION)));

            // Both parts count.
            begin(conn, &id, "opus").unwrap();
            assert_eq!(field(conn, "runs", &id, "wait_until"), None);
            end(conn, &id, CHECKING, None, None, &part).unwrap();
            assert_eq!(field(conn, "runs", &id, "num_turns").as_deref(), Some("10"));
            assert_eq!(field(conn, "runs", &id, "cost_usd").as_deref(), Some("3.0"));
            assert_eq!(field(conn, "runs", &id, "input_tokens"), None);
        });
    }

    fn next_like(conn: &Mutex<Connection>, id: &str) -> Run {
        find(&*conn.lock().unwrap(), "r.id = ?1", Some(id)).unwrap().unwrap().0
    }

    #[test]
    fn the_session_is_kept_for_the_pack_too() {
        with_runs(|conn, root, logs, pack| {
            let id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            keep_session(conn, root, &next_like(conn, &id), SESSION).unwrap();
            assert_eq!(next_like(conn, &id).pack_session.as_deref(), Some(SESSION));
            // In pack.json as well: a rescan changes nothing.
            assert!(!packs::rescan(conn, root).unwrap());
        });
    }

    #[test]
    fn tasks_stay_with_their_session() {
        with_runs(|conn, root, logs, pack| {
            let task = |status: &str| Task { id: "1".into(), subject: "Übungen".into(), status: status.into() };
            let of = |session| session_tasks(conn, pack, session).unwrap();
            let other = "11111111-2222-4333-8444-555555555555";
            let first = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            begin(conn, &first, "opus").unwrap();
            keep_session(conn, root, &next_like(conn, &first), SESSION).unwrap();
            assert_eq!(of(SESSION), []);
            keep_tasks(conn, &first, &[task("in_progress")]).unwrap();

            // Prep ends mid-run, the logs are deleted: the list is still there.
            recover(conn).unwrap();
            prune(conn, logs, 0).unwrap();
            assert_eq!(of(SESSION), [task("in_progress")]);
            assert_eq!(of(other), []);
            assert_eq!(session_tasks(conn, "another pack", SESSION).unwrap(), []);

            // A run that hasn't changed it yet leaves it, then its own counts.
            let second = add(conn, root, logs, pack, "continue", &texts()).unwrap();
            keep_session(conn, root, &next_like(conn, &second), SESSION).unwrap();
            assert_eq!(of(SESSION), [task("in_progress")]);
            keep_tasks(conn, &second, &[task("completed")]).unwrap();
            keep_session(conn, root, &next_like(conn, &second), SESSION).unwrap();
            assert_eq!(of(SESSION), [task("completed")]);

            // Its session was gone and it got a new one: that starts empty.
            keep_session(conn, root, &next_like(conn, &second), other).unwrap();
            assert_eq!(of(other), []);
            assert_eq!(of(SESSION), [task("in_progress")]);

            conn.lock().unwrap().execute("UPDATE runs SET tasks = 'not json'", []).unwrap();
            assert_eq!(of(SESSION), []);
        });
    }

    #[test]
    fn only_a_pack_never_made_can_be_thrown_away_by_cancelling() {
        with_runs(|conn, root, logs, pack| {
            assert!(cancel_unmade(conn, "another").is_err());
            let id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            assert_eq!(next(conn, 0).unwrap().unwrap().pack_status, packs::NEW);
            // Claude's run is the runner's to stop; the folder waits for it.
            begin(conn, &id, "opus").unwrap();
            cancel_unmade(conn, pack).unwrap();
            assert!(refuse_while_running(conn, Some(pack)).is_err());
            // It finished just before it could be stopped: not checked any more.
            end(conn, &id, CHECKING, None, None, &Numbers::default()).unwrap();
            cancel_unmade(conn, pack).unwrap();
            assert_eq!(status(conn, &id), CANCELLED);
            assert!(finish_check(conn, root, logs, &id, report(&[], false), 2).is_err());

            // Once made, never: not while it is being fixed either.
            let id = add(conn, root, logs, pack, "continue", &texts()).unwrap();
            finished(conn, &id);
            finish_check(conn, root, logs, &id, report(&["bad"], false), 2).unwrap();
            let repair = add(conn, root, logs, pack, REPAIR, &texts()).unwrap();
            assert!(cancel_unmade(conn, pack).unwrap_err().contains("already"));
            assert_eq!(status(conn, &repair), QUEUED);
        });
    }

    #[test]
    fn a_pack_without_errors_is_ready() {
        with_runs(|conn, root, logs, pack| {
            let id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            assert!(finish_check(conn, root, logs, &id, report(&[], false), 2).is_err(), "not finished yet");
            finished(conn, &id);
            assert_eq!(next(conn, 0).unwrap(), None);
            let (run, checked) = finish_check(conn, root, logs, &id, report(&[], false), 2).unwrap();
            assert_eq!((run.title.as_str(), checked), ("Recht", Checked::Ready));
            assert_eq!(status(conn, &id), DONE);
            assert_eq!(field(conn, "packs", pack, "status").as_deref(), Some(packs::READY));
            assert!(!packs::rescan(conn, root).unwrap());
            assert!(finish_check(conn, root, logs, &id, report(&[], false), 2).is_err(), "only once");
        });
    }

    #[test]
    fn errors_are_repaired_so_many_times_and_then_need_a_look() {
        with_runs(|conn, root, logs, pack| {
            let mut id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            for round in 1..=2 {
                finished(conn, &id);
                let (_, checked) = finish_check(conn, root, logs, &id, report(&["bad"], true), 2).unwrap();
                assert_eq!(checked, Checked::Repairing);
                assert_eq!(field(conn, "packs", pack, "status").as_deref(), Some(packs::NEW));
                let run = next(conn, 0).unwrap().unwrap();
                assert_eq!((run.kind.as_str(), run.round), (REPAIR, round));
                assert!(read_prompt(&folder(logs, &run.id), false).is_ok());
                id = run.id;
            }
            finished(conn, &id);
            let (_, checked) = finish_check(conn, root, logs, &id, report(&["bad"], true), 2).unwrap();
            assert_eq!(checked, Checked::Review);
            assert_eq!(next(conn, 0).unwrap(), None);
            assert_eq!(field(conn, "packs", pack, "status").as_deref(), Some(packs::REVIEW));
            // It survives a rescan: pack.json says so too.
            assert!(!packs::rescan(conn, root).unwrap());

            // "Try to fix" is one run.
            let id = add(conn, root, logs, pack, REPAIR, &texts()).unwrap();
            finished(conn, &id);
            let (_, checked) = finish_check(conn, root, logs, &id, report(&["bad"], true), 2).unwrap();
            assert_eq!(checked, Checked::Review);
        });
    }

    #[test]
    fn no_repair_rounds_means_none() {
        with_runs(|conn, root, logs, pack| {
            let id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            finished(conn, &id);
            let (_, checked) = finish_check(conn, root, logs, &id, report(&["bad"], true), 0).unwrap();
            assert_eq!(checked, Checked::Review);
        });
    }

    #[test]
    fn a_check_that_fails_frees_the_queue() {
        with_runs(|conn, root, logs, pack| {
            let id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            fail_check(conn, &id, "not checking").unwrap();
            assert_eq!(status(conn, &id), QUEUED);
            finished(conn, &id);
            fail_check(conn, &id, "why").unwrap();
            assert_eq!((status(conn, &id).as_str(), field(conn, "runs", &id, "error").as_deref()), (FAILED, Some("why")));
        });
    }

    #[test]
    fn old_logs_go_and_the_ones_still_needed_stay() {
        with_runs(|conn, root, logs, pack| {
            let mut ids = Vec::new();
            for _ in 0..3 {
                let id = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
                end(conn, &id, CANCELLED, None, None, &Numbers::default()).unwrap();
                ids.push(id);
            }
            let queued = add(conn, root, logs, pack, GENERATE, &texts()).unwrap();
            let orphan = logs.join(Uuid::new_v4().to_string());
            fs::create_dir(&orphan).unwrap();
            fs::create_dir(logs.join("something else")).unwrap();
            prune(conn, logs, 1).unwrap();
            assert!(log_path(conn, logs, &ids[0]).is_err(), "deleted");
            assert!(log_path(conn, logs, "something else").is_err(), "not a run");
            assert_eq!(log_path(conn, logs, &ids[2]).unwrap(), folder(logs, &ids[2]));
            let log = folder(logs, &ids[2]).join("stream.jsonl");
            fs::write(&log, "{}").unwrap();
            assert_eq!(log_path(conn, logs, &ids[2]).unwrap(), log);
            let there = |id: &str| folder(logs, id).exists();
            assert_eq!(ids.iter().map(|id| there(id)).collect::<Vec<_>>(), [false, false, true]);
            assert!(there(&queued) && there("something else") && !orphan.exists());
            assert_eq!(field(conn, "runs", &ids[0], "log_dir"), None);
            prune(conn, logs, 0).unwrap();
            assert!(!there(&ids[2]) && there(&queued));
        });
    }
}
