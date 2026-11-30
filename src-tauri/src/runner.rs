//! Does the runs in the queue (runs.rs), one after another, on one thread:
//! starts Claude (claude.rs), reads what it says (progress.rs), and tells the
//! windows and the tray.
//!
//! Locks: `packs_lock` is held while a run starts and while it ends, never
//! while Claude works. `current` is only held to read or replace it.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::Value as Json;
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::chat::Which;
use crate::claude::{self, Limits, RunArgs, Session};
use crate::packs;
use crate::progress::{log_line, Numbers, Outcome, Progress, Watch};
use crate::runs::{self, Run};
use crate::settings::Settings;
use crate::{announce_data_change, db_conn, navigate_main, packs_root, update_tray_run, AppState, MAIN};

/// How often the queue is looked at when nothing wakes it: for the end of the
/// usage limit, also after the computer slept.
const LOOK_EVERY: Duration = Duration::from_secs(15);
/// How long quitting waits for Claude to be ended.
const QUIT_WAIT: Duration = Duration::from_secs(3);
/// The test run's, for a slow connection.
const TEST_LIMIT: Duration = Duration::from_secs(120);

/// The run going on, as the windows see it ("run-progress").
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Current {
    pub run_id: String,
    pub pack_id: String,
    pub title: String,
    /// The pack was never made: cancelling can throw all of it away.
    pub unmade: bool,
    /// Milliseconds since 1970.
    pub started_at: u64,
    #[serde(flatten)]
    pub progress: Progress,
}

#[derive(Default)]
pub struct Runner {
    current: Mutex<Option<Current>>,
    /// For the run in `current`.
    cancel: AtomicBool,
    quitting: AtomicBool,
    /// Whether the queue changed since it was last looked at.
    changed: Mutex<bool>,
    wake: Condvar,
}

impl Runner {
    pub fn current(&self) -> Option<Current> {
        self.current.lock().unwrap().clone()
    }

    /// Look at the queue now.
    pub fn look(&self) {
        *self.changed.lock().unwrap() = true;
        self.wake.notify_all();
    }

    /// Stop run `id` if it is the one going on. The caller holds `packs_lock`.
    pub fn cancel(&self, id: &str) -> bool {
        let is_current = self.current.lock().unwrap().as_ref().is_some_and(|c| c.run_id == id);
        if is_current {
            self.cancel.store(true, Ordering::SeqCst);
        }
        is_current
    }

    /// The same for whatever run of this pack is going on.
    pub fn cancel_pack(&self, pack_id: &str) {
        if self.current.lock().unwrap().as_ref().is_some_and(|c| c.pack_id == pack_id) {
            self.cancel.store(true, Ordering::SeqCst);
        }
    }

    fn stopping(&self) -> bool {
        self.cancel.load(Ordering::SeqCst) || self.quitting.load(Ordering::SeqCst)
    }

    /// Prep is ending: end Claude. The run stays "running" in the database,
    /// and the next start calls it interrupted.
    pub fn quit(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        self.look();
        let start = Instant::now();
        while self.current.lock().unwrap().is_some() && start.elapsed() < QUIT_WAIT {
            thread::sleep(Duration::from_millis(50));
        }
    }

    fn wait(&self) {
        let changed = self.changed.lock().unwrap();
        let (mut changed, _) = self.wake.wait_timeout_while(changed, LOOK_EVERY, |c| !*c).unwrap();
        *changed = false;
    }
}

fn unix() -> Duration {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default()
}

/// Where each run has its folder.
pub fn logs_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|d| d.join("runs")).map_err(|e| e.to_string())
}

fn plugin_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().resolve("prep-plugin", BaseDirectory::Resource).map_err(|e| e.to_string())
}

/// Start the thread. Called once, after the state is there.
pub fn start(app: AppHandle) {
    if let Err(e) = runs::recover(&db_conn(&app)) {
        eprintln!("{e}");
    }
    thread::spawn(move || {
        let state = app.state::<AppState>();
        loop {
            if state.runner.quitting.load(Ordering::SeqCst) {
                return;
            }
            match take_next(&app) {
                Ok(Some((run, ready))) => {
                    announce_data_change(&app);
                    if let Some(now) = state.runner.current() {
                        publish(&app, &now.progress);
                    }
                    let ended = ready.and_then(|ready| make(&app, &run, &ready));
                    finish(&app, &run, ended);
                }
                Ok(None) => state.runner.wait(),
                Err(e) => {
                    eprintln!("{e}");
                    state.runner.wait();
                }
            }
        }
    });
}

/// What a run needs, found out before it starts.
struct Ready {
    settings: Settings,
    program: PathBuf,
    plugin: PathBuf,
    pack: PathBuf,
    folder: PathBuf,
}

fn prepare(app: &AppHandle, run: &Run, root: &Path) -> Result<Ready, String> {
    let settings = app.state::<AppState>().settings.lock().unwrap().clone();
    let pack = packs::pack_dir(&db_conn(app), root, &run.pack_id)?;
    let plugin = plugin_dir(app)?;
    claude::copy_formats(&plugin, &pack)?;
    let program = claude::find(settings.claude_path.as_deref())
        .ok_or_else(|| format!("{} Look in Settings.", claude::NOT_FOUND))?;
    let folder = runs::folder(&logs_dir(app)?, &run.id);
    Ok(Ready { settings, program, plugin, pack, folder })
}

/// Take the next run from the queue, if one can start, and mark it as running.
fn take_next(app: &AppHandle) -> Result<Option<(Run, Result<Ready, String>)>, String> {
    let state = app.state::<AppState>();
    let conn = db_conn(app);
    let _lock = state.packs_lock.lock().map_err(|_| "Packs lock poisoned")?;
    let Some(run) = runs::next(&conn, unix().as_secs() as i64)? else { return Ok(None) };
    let ready = packs_root(app).and_then(|root| prepare(app, &run, &root));
    let model = state.settings.lock().unwrap().model.clone();
    runs::begin(&conn, &run.id, &model)?;
    state.runner.cancel.store(false, Ordering::SeqCst);
    *state.runner.current.lock().unwrap() = Some(Current {
        run_id: run.id.clone(),
        pack_id: run.pack_id.clone(),
        title: run.title.clone(),
        unmade: run.pack_status == packs::NEW,
        started_at: unix().as_millis() as u64,
        progress: Progress { step: "Starting Claude".into(), ..Progress::default() },
    });
    Ok(Some((run, ready)))
}

/// Show the progress everywhere.
fn publish(app: &AppHandle, progress: &Progress) {
    let runner = &app.state::<AppState>().runner;
    // The main thread may be waiting for this one, and the tray needs it.
    if runner.quitting.load(Ordering::SeqCst) {
        return;
    }
    let now = {
        let mut current = runner.current.lock().unwrap();
        let Some(current) = current.as_mut() else { return };
        current.progress = progress.clone();
        current.clone()
    };
    let _ = app.emit("run-progress", &now);
    update_tray_run(app, Some(&now));
}

/// Run Claude, and again where docs/RUNNER.md §5 says so: without a session
/// that is gone, and with another model when the chosen one can't be used.
fn make(app: &AppHandle, run: &Run, ready: &Ready) -> Result<(Outcome, Numbers), String> {
    let started = Instant::now();
    let conn = db_conn(app);
    claude::check_version(&ready.program)?;
    // A run the limit cut in two goes on where it was.
    let mut own = run.session_id.clone();
    let mut go_on = own.is_some();
    let mut session_gone = false;
    let mut model = ready.settings.model.clone();
    let mut progress = app.state::<AppState>().runner.current().map(|c| c.progress).unwrap_or_default();
    let mut numbers = Numbers::default();
    loop {
        publish(app, &progress);
        let fresh = Uuid::new_v4().to_string();
        let resume = match &own {
            Some(id) => Some(id.as_str()),
            None if run.kind == runs::GENERATE || session_gone => None,
            None => run.pack_session.as_deref(),
        };
        let session = resume.map_or(Session::New(&fresh), Session::Resume);
        let prompt = runs::read_prompt(&ready.folder, go_on)?;
        let (watch, outcome) = attempt(app, run, ready, &model, session, &prompt, progress, started)?;
        numbers = numbers.plus(watch.numbers());
        progress = watch.progress;
        let at = started.elapsed().as_secs();
        match outcome {
            Outcome::NoSession if !session_gone => {
                progress.note(at, "The last conversation is gone, starting a new one", false);
                session_gone = true;
                own = None;
            }
            Outcome::NoModel(why) if model != claude::FALLBACK_MODEL => {
                progress.note(at, why, true);
                progress.note(at, format!("Using {} instead", claude::FALLBACK_MODEL), false);
                model = claude::FALLBACK_MODEL.into();
                runs::set_model(&conn, &run.id, &model)?;
                if watch.worked {
                    own = watch.session_id;
                    go_on = own.is_some() || go_on;
                }
            }
            other => return Ok((other, numbers)),
        }
        if app.state::<AppState>().runner.stopping() {
            return Ok((Outcome::Cancelled, numbers));
        }
    }
}

/// Run Claude once.
#[allow(clippy::too_many_arguments)]
fn attempt(
    app: &AppHandle,
    run: &Run,
    ready: &Ready,
    model: &str,
    session: Session,
    prompt: &str,
    progress: Progress,
    started: Instant,
) -> Result<(Watch, Outcome), String> {
    let Ready { settings, program, plugin, pack, folder } = ready;
    let state = app.state::<AppState>();
    let conn = db_conn(app);
    let args = RunArgs {
        model,
        effort: &settings.effort,
        session,
        pack_id: &run.pack_id,
        plugin,
        system_file: &folder.join(runs::SYSTEM_FILE),
    };
    let use_api_key = claude::use_env(settings.use_env_sign_in, &claude::env_sign_in())?;
    let mut cmd = claude::command(program, &args.list(), use_api_key);
    cmd.current_dir(pack);
    let limits = Limits {
        stall: Duration::from_secs(60 * settings.stall_minutes as u64),
        total: Duration::from_secs(60 * settings.timeout_minutes as u64),
        exit: Duration::from_secs(15),
    };
    let append = |name: &str| File::options().create(true).append(true).open(folder.join(name));
    let mut log = settings.keep_run_logs.then(|| append("stream.jsonl").ok()).flatten();
    let mut watch = Watch::new(pack, use_api_key);
    watch.progress = progress;
    watch.set_tasks(match session {
        Session::Resume(id) => runs::session_tasks(&conn, &run.pack_id, id)?,
        Session::New(_) => Vec::new(),
    });
    publish(app, &watch.progress);
    let mut shown = watch.progress.clone();
    let mut kept = false;
    let mut kept_tasks = watch.tasks();

    let ended = claude::run(cmd, prompt, &limits, || state.runner.stopping(), |line| {
        let event = serde_json::from_slice::<Json>(line).ok();
        if let Some(log) = &mut log {
            let _ = log.write_all(&log_line(line, event.as_ref()));
        }
        let Some(event) = event else { return Ok(false) };
        watch.take(&event, started.elapsed().as_secs())?;
        if let (false, true, Some(session)) = (kept, watch.worked, &watch.session_id) {
            kept = true;
            let _lock = state.packs_lock.lock().map_err(|_| "Packs lock poisoned")?;
            // Without it only going on later is lost, not this run.
            if let Err(e) = packs_root(app).and_then(|root| runs::keep_session(&conn, &root, run, session)) {
                eprintln!("{e}");
            }
        }
        // At every change: Prep can end at any time. After the session, which
        // is what they are found by.
        if kept && watch.tasks() != kept_tasks {
            kept_tasks = watch.tasks();
            let _lock = state.packs_lock.lock().map_err(|_| "Packs lock poisoned")?;
            if let Err(e) = runs::keep_tasks(&conn, &run.id, &kept_tasks) {
                eprintln!("{e}");
            }
        }
        if watch.progress != shown {
            shown = watch.progress.clone();
            publish(app, &shown);
        }
        Ok(watch.has_result())
    })
    .map_err(|e| format!("Claude Code could not be started: {e}"))?;

    if settings.keep_run_logs && !ended.stderr.is_empty() {
        if let Ok(mut file) = append("stderr.txt") {
            let _ = file.write_all(ended.stderr.as_bytes());
        }
    }
    let outcome = watch.outcome(&ended, unix().as_secs() as i64);
    Ok((watch, outcome))
}

/// Write down how the run ended, and tell everyone.
fn finish(app: &AppHandle, run: &Run, ended: Result<(Outcome, Numbers), String>) {
    let state = app.state::<AppState>();
    let conn = db_conn(app);
    let (outcome, numbers) = ended.unwrap_or_else(|why| (Outcome::Failed(why), Numbers::default()));
    let quitting = state.runner.quitting.load(Ordering::SeqCst);
    let mut notice = None;
    // One that has been made is still there.
    let not_done = if run.pack_status == packs::NEW { "could not be made" } else { "could not be finished" };
    {
        let _lock = state.packs_lock.lock().unwrap_or_else(|e| e.into_inner());
        let done = match outcome {
            // The next start makes it interrupted, or, when it was done just
            // in time, checks it.
            Outcome::Cancelled if quitting => Ok(()),
            Outcome::Done => runs::end(&conn, &run.id, runs::CHECKING, None, None, &numbers),
            Outcome::Cancelled => runs::end(&conn, &run.id, runs::CANCELLED, None, None, &numbers),
            Outcome::Limit(until) => {
                notice = Some("is waiting: your Claude limit is used up. Prep goes on when it resets.".into());
                runs::end(&conn, &run.id, runs::WAITING, None, Some(until), &numbers)
            }
            Outcome::Failed(why) | Outcome::NoModel(why) => {
                notice = Some(format!("{not_done}. {why}"));
                runs::end(&conn, &run.id, runs::FAILED, Some(&why), None, &numbers)
            }
            Outcome::NoSession => {
                let why = "Claude Code could not find its conversation about this pack.";
                notice = Some(format!("{not_done}. {why}"));
                runs::end(&conn, &run.id, runs::FAILED, Some(why), None, &numbers)
            }
        };
        if let Err(e) = done {
            eprintln!("{e}");
        }
        *state.runner.current.lock().unwrap() = None;
        tidy(app);
    }
    if quitting {
        return;
    }
    let _ = app.emit("run-progress", None::<Current>);
    update_tray_run(app, None);
    announce_data_change(app);
    if let Some(notice) = notice {
        notify(app, run, &notice);
    }
}

/// How long throwing a pack away waits for Claude to be gone.
const DISCARD_WAIT: Duration = Duration::from_secs(10);

/// Cancel completely: stop Claude, and the pack to the recycle bin. Only for a
/// pack that was never made.
pub fn discard(app: &AppHandle, pack_id: &str) -> Result<(), String> {
    let state = app.state::<AppState>();
    let conn = db_conn(app);
    let start = Instant::now();
    loop {
        {
            let _lock = state.packs_lock.lock().map_err(|_| "Packs lock poisoned")?;
            // Looked at each time: without the lock it may have been made.
            runs::cancel_unmade(&conn, pack_id)?;
            state.runner.cancel_pack(pack_id);
            if runs::refuse_while_running(&conn, Some(pack_id)).is_ok() {
                state.chats.end(Which::Pack(pack_id))?;
                packs::delete(&conn, &packs_root(app)?, pack_id, to_trash_soon)?;
                tidy(app);
                return Ok(());
            }
        }
        if start.elapsed() > DISCARD_WAIT {
            return Err("Claude is still stopping. Try again in a moment.".into());
        }
        // Not holding the lock: the run needs it to end.
        thread::sleep(Duration::from_millis(100));
    }
}

/// To the recycle bin. Windows can keep a folder a moment longer than the
/// program that worked in it.
fn to_trash_soon(path: &Path) -> Result<(), String> {
    for _ in 0..10 {
        if packs::to_trash(path).is_ok() {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(200));
    }
    packs::to_trash(path)
}

/// Delete run folders that are no longer needed.
fn tidy(app: &AppHandle) {
    let keep = if app.state::<AppState>().settings.lock().unwrap().keep_run_logs { runs::LOGS_KEPT } else { 0 };
    if let Err(e) = logs_dir(app).and_then(|logs| runs::prune(&db_conn(app), &logs, keep)) {
        eprintln!("{e}");
    }
}

/// A notification about a run's pack, unless the user is looking at Prep.
pub fn notify(app: &AppHandle, run: &Run, what: &str) {
    let looking = app.get_webview_window(MAIN).is_some_and(|w| w.is_focused().unwrap_or(false));
    if !looking {
        if let Err(e) = show_notification(app, &run.pack_id, &format!("{} {what}", run.title)) {
            eprintln!("{e}");
        }
    }
}

/// Clicking it opens the pack.
#[cfg(windows)]
fn show_notification(app: &AppHandle, pack_id: &str, text: &str) -> Result<(), String> {
    use tauri_winrt_notification::Toast;
    // Windows only shows notifications of installed programs, so a development
    // build borrows PowerShell's name.
    let sender = if cfg!(debug_assertions) { Toast::POWERSHELL_APP_ID } else { app.config().identifier.as_str() };
    let (handle, route) = (app.clone(), format!("/packs/{pack_id}"));
    Toast::new(sender)
        .title("Prep")
        .text1(text)
        .on_activated(move |_| {
            navigate_main(&handle, &route);
            Ok(())
        })
        .show()
        .map_err(|e| e.to_string())
}

/// The plugin doesn't say when it is clicked.
#[cfg(not(windows))]
fn show_notification(app: &AppHandle, _pack_id: &str, text: &str) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification().builder().title("Prep").body(text).show().map_err(|e| e.to_string())
}

// ---- Settings → Test ---------------------------------------------------------------

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tested {
    version: String,
    model: String,
    /// "none" for the subscription, but also for a token.
    api_key_source: String,
    auth_method: Option<String>,
    other_server: bool,
    duration_ms: u64,
}

/// Ask Claude for one word. Costs a few tokens.
pub fn test(app: &AppHandle) -> Result<Tested, String> {
    let settings = app.state::<AppState>().settings.lock().unwrap().clone();
    let program = claude::find(settings.claude_path.as_deref()).ok_or(claude::NOT_FOUND)?;
    let version = claude::check_version(&program)?;
    // An empty folder: there is nothing to read in it.
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("test");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let args = [
        "-p", "--output-format", "stream-json", "--verbose", "--tools", "", "--restricted", "--strict-mcp-config",
        "--no-session-persistence", "--model", &settings.model,
    ]
    .map(Into::into);
    let use_api_key = claude::use_env(settings.use_env_sign_in, &claude::env_sign_in())?;
    let mut cmd = claude::command(&program, &args, use_api_key);
    cmd.current_dir(&dir);
    let start = Instant::now();
    let done = claude::run_short(cmd, "Reply with the single word OK.", TEST_LIMIT)
        .map_err(|e| format!("Claude Code did not work: {e}."))?;
    let duration_ms = start.elapsed().as_millis() as u64;

    let mut watch = Watch::new(&dir, use_api_key);
    let mut init = Json::Null;
    for event in done.stdout.lines().filter_map(|l| serde_json::from_str::<Json>(l).ok()) {
        if event.get("subtype").and_then(Json::as_str) == Some("init") {
            // Without Prep's skill, so the checks of a real run don't apply.
            init = event;
        } else {
            watch.take(&event, 0)?;
        }
    }
    let ended = claude::Ended { stop: None, code: done.code, stderr: done.stderr };
    match watch.outcome(&ended, unix().as_secs() as i64) {
        Outcome::Done => {}
        Outcome::Limit(_) => return Err("Claude Code works, but your Claude limit is used up for now.".into()),
        Outcome::Failed(why) | Outcome::NoModel(why) => return Err(why),
        Outcome::NoSession | Outcome::Cancelled => return Err("Claude Code did not answer.".into()),
    }
    let text = |key: &str| init.get(key).and_then(Json::as_str).unwrap_or_default().to_owned();
    Ok(Tested {
        version,
        model: text("model"),
        api_key_source: text("apiKeySource"),
        auth_method: claude::auth_method(&program, use_api_key),
        other_server: claude::other_server(use_api_key, std::env::var_os("ANTHROPIC_BASE_URL").as_deref()),
        duration_ms,
    })
}
