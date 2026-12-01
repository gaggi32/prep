//! What is found on websites: Web imports (imports.rs) and the questions to
//! Claude (ask.rs). All commands are the main window's.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};
use uuid::Uuid;

use crate::ask::{self, Asks, Reply};
use crate::imports::{Code, Found, Import, Store, MAX_STORE};
use crate::old_extension::{self, Old};
use crate::packs::MAX_SOURCES;
use crate::{db_conn, main_only, materials, off_main, stage, AppState, Staged, MAIN};

pub struct ImportsState {
    store: Arc<Store>,
    asks: Asks,
}

fn state(app: &AppHandle) -> &ImportsState {
    app.state::<ImportsState>().inner()
}

fn text(code: Code) -> String {
    match code {
        "cancelled" => "One of these imports isn't there any more.",
        "disk_full" => "There is no room left on the disk.",
        _ => "Could not read or change the web imports.",
    }
    .into()
}

fn claude(app: &AppHandle, question: &ask::Question, stop: &dyn Fn() -> bool) -> Result<Reply, Code> {
    let settings = app.state::<AppState>().settings.lock().map_err(|_| "internal")?.clone();
    ask::answer(&asks_dir(app).ok_or("internal")?, &settings, question, stop)
}

fn asks_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("asks"))
}

/// At start, with what is left from before. Nothing of it stops Prep.
pub fn start(app: &AppHandle) -> Result<(), String> {
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let conn = db_conn(app);
    let store = Arc::new(Store::new(data.join("imports"), conn.clone()));
    app.manage(ImportsState { store: store.clone(), asks: Asks::default() });
    if let Some(dir) = asks_dir(app) {
        ask::tidy(&dir);
    }
    if let Err(code) = store.tidy() {
        eprintln!("web imports: {code}");
    }
    if let Err(e) = old_extension::forget_browsers(&*conn.lock().map_err(|_| "Database lock poisoned")?) {
        eprintln!("old browser extension: {e}");
    }
    let entries: PathBuf = if cfg!(windows) {
        "Software".into()
    } else {
        app.path().data_dir().map_err(|e| e.to_string())?
    };
    // For tests: another place, so they don't change any browser's entries.
    #[cfg(debug_assertions)]
    let entries = std::env::var_os("PREP_DEV_BROWSER_ENTRIES").map_or(entries, PathBuf::from);
    let old = Old { dir: data.join("browser"), host: app.config().identifier.clone(), entries };
    let helper = std::env::current_exe().map_err(|e| e.to_string()).and_then(|app| old_extension::remove_helper(&app));
    old.remove().and(helper)
}

/// Prep is ending.
pub fn quit(app: &AppHandle) {
    if let Some(state) = app.try_state::<ImportsState>() {
        state.asks.quit();
    }
}

// ---- commands: web imports -------------------------------------------------------

#[derive(Serialize)]
pub struct Imports {
    items: Vec<Import>,
    used: u64,
    max: u64,
    /// How many files a pack takes.
    sources: usize,
}

#[tauri::command]
pub async fn list_imports(app: AppHandle, window: WebviewWindow) -> Result<Imports, String> {
    main_only(&window)?;
    off_main(&app, |app| {
        let store = &state(app).store;
        Ok(Imports { items: store.list().map_err(text)?, used: store.used().map_err(text)?, max: MAX_STORE, sources: MAX_SOURCES })
    })
    .await
}

#[tauri::command]
pub async fn delete_imports(app: AppHandle, window: WebviewWindow, ids: Vec<String>) -> Result<(), String> {
    main_only(&window)?;
    let result = off_main(&app, move |app| state(app).store.delete(&ids).map_err(text)).await;
    // For the count in the bar. Some can be gone even when one failed.
    let _ = app.emit_to(MAIN, "imports-changed", ());
    result
}

/// Add imports to New pack's materials, named by their ids. They stay in the
/// list; a pack gets copies.
#[tauri::command]
pub async fn stage_imports(app: AppHandle, window: WebviewWindow, ids: Vec<String>) -> Result<Staged, String> {
    main_only(&window)?;
    stage(&app, MAIN, move |app| Ok(materials::look(state(app).store.paths(&ids).map_err(text)?))).await
}

// ---- commands: searching a website (site.rs) ---------------------------------------
// Errors are codes.

#[tauri::command]
pub async fn site_ask(app: AppHandle, window: WebviewWindow, question: ask::Question) -> Result<Uuid, String> {
    main_only(&window)?;
    let for_claude = app.clone();
    Ok(state(&app).asks.start(move |stop| claude(&for_claude, &question, stop))?)
}

/// Its answer, once it is there. It waits here: the page's own timers are
/// slowed down while its window is hidden.
#[tauri::command]
pub async fn site_answer(app: AppHandle, window: WebviewWindow, id: Uuid) -> Result<Reply, String> {
    main_only(&window)?;
    loop {
        if let Some(reply) = state(&app).asks.result(&id)? {
            return Ok(reply);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
}

#[tauri::command]
pub fn site_stop_ask(app: AppHandle, window: WebviewWindow, id: Uuid) -> Result<(), String> {
    main_only(&window)?;
    state(&app).asks.stop(&id);
    Ok(())
}

/// Put something that was found into Web imports: its content, and the rest in
/// a header, as JSON because a header takes only ASCII. Its id there.
#[tauri::command]
pub async fn site_save(app: AppHandle, window: WebviewWindow, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    main_only(&window)?;
    let found = request.headers().get("x-found").and_then(|f| serde_json::from_slice::<Found>(f.as_bytes()).ok());
    let (Some(found), tauri::ipc::InvokeBody::Raw(data)) = (found, request.body()) else {
        return Err("bad_message".into());
    };
    let data = data.clone();
    let id = off_main(&app, move |app| Ok(state(app).store.save(&found, &data)?)).await?;
    let _ = app.emit_to(MAIN, "imports-changed", ());
    Ok(id)
}
