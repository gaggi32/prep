//! The browser extension in the app: the running connection (browser.rs), its
//! commands, and Web imports (imports.rs). All commands are the main window's.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, WebviewWindow};

use crate::browser::{self, Approvals, Host, Pairing, Question};
use crate::browser_setup::{extension_ids, Browser, Entry, Setup, BROWSERS};
use crate::imports::{Code, Import, Store, MAX_STORE};
use crate::packs::MAX_SOURCES;
use crate::extension_app;
use crate::{db_conn, main_only, materials, off_main, show_main, stage, Staged, MAIN};

pub struct BrowserState {
    store: Store,
    conn: Arc<Mutex<Connection>>,
    approvals: Approvals,
    listening: AtomicBool,
    /// The page shows Web imports when it next looks: just started, it can't
    /// hear an event yet.
    show: AtomicBool,
}

fn state(app: &AppHandle) -> &BrowserState {
    app.state::<BrowserState>().inner()
}

fn text(code: Code) -> String {
    match code {
        "cancelled" => "One of these imports isn't there any more.",
        "disk_full" => "There is no room left on the disk.",
        _ => "Could not read or change the web imports.",
    }
    .into()
}

struct Link(AppHandle);

impl Host for Link {
    fn store(&self) -> &Store {
        &state(&self.0).store
    }
    fn conn(&self) -> &Mutex<Connection> {
        &state(&self.0).conn
    }
    fn knows(&self, extension: &str) -> bool {
        extension_ids().iter().any(|id| id == extension)
    }
    fn approve(&self, extension: &str) -> Result<bool, Code> {
        state(&self.0).approvals.ask(extension, || {
            show_main(&self.0);
            let _ = self.0.emit_to(MAIN, "browser-news", ());
        })
    }
    fn show(&self) {
        state(&self.0).show.store(true, Ordering::SeqCst);
        show_main(&self.0);
        let _ = self.0.emit_to(MAIN, "browser-news", ());
    }
    fn installed(&self) -> Option<String> {
        extension_app::folder(&self.0).ok()?.installed().version
    }
    fn received(&self, pairing: &str, test: bool) {
        if test {
            browser::note_tested(self.conn(), pairing);
        }
        let _ = self.0.emit_to(MAIN, if test { "browser-tested" } else { "imports-changed" }, ());
    }
    fn connected(&self, pairing: &str, version: &str) {
        browser::note_seen(self.conn(), pairing, version);
        let _ = self.0.emit_to(MAIN, "browser-connected", ());
    }
}

fn setup(app: &AppHandle) -> Result<Setup, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("browser");
    let entries: PathBuf = if cfg!(windows) {
        "Software".into()
    } else {
        app.path().data_dir().map_err(|e| e.to_string())?
    };
    // For tests: another place, so they don't change any browser's entries.
    #[cfg(debug_assertions)]
    let entries = std::env::var_os("PREP_DEV_BROWSER_ENTRIES").map_or(entries, PathBuf::from);
    Ok(Setup { dir, host: app.config().identifier.clone(), entries })
}

/// Install or renew the helper from this Prep.
fn install(setup: &Setup) -> Result<(), String> {
    let app = std::env::current_exe().map_err(|e| e.to_string())?;
    let bundled = app.with_file_name(format!("prep-bridge{}", std::env::consts::EXE_SUFFIX));
    setup.install(&bundled, &app, &extension_ids())
}

/// Listen for the helper. Only once the user has set the extension up.
fn listen(app: &AppHandle, setup: &Setup) {
    if state(app).listening.swap(true, Ordering::SeqCst) {
        return;
    }
    let (app, name) = (app.clone(), setup.ipc_name());
    tauri::async_runtime::spawn(async move {
        let mut listener = match prep_bridge::ipc::Listener::bind(&name) {
            Ok(listener) => listener,
            Err(e) => {
                eprintln!("browser connection: {:?}", e.kind());
                state(&app).listening.store(false, Ordering::SeqCst);
                return;
            }
        };
        let host = Arc::new(Link(app));
        loop {
            match listener.accept().await {
                Ok(stream) => {
                    let host = host.clone();
                    tauri::async_runtime::spawn(async move {
                        // It ends with an error whenever the browser is closed.
                        let _ = browser::serve(stream, host).await;
                    });
                }
                // About one connection, or lasting: don't spin.
                Err(_) => tokio::time::sleep(Duration::from_millis(200)).await,
            }
        }
    });
}

/// At start. A helper that is in use is renewed, for after an update or a
/// move of Prep; browsers without our entry are left as they are.
pub fn start(app: &AppHandle) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("imports");
    let conn = db_conn(app);
    app.manage(BrowserState {
        store: Store::new(dir, conn.clone()),
        conn,
        approvals: Approvals::default(),
        listening: AtomicBool::new(false),
        show: AtomicBool::new(false),
    });
    if let Err(code) = state(app).store.tidy() {
        eprintln!("web imports: {code}");
    }
    if let Err(e) = extension_app::folder(app)?.recover() {
        eprintln!("browser extension: {e}");
    }
    let setup = setup(app)?;
    if setup.in_use() {
        listen(app, &setup);
        install(&setup)?;
        for browser in setup.chosen() {
            // Another program's entry is left alone, and is no reason to stop.
            if let Err(e) = setup.register(browser) {
                eprintln!("browser extension: {e}");
            }
        }
    }
    Ok(())
}

// ---- commands: the connection --------------------------------------------------

#[derive(Serialize)]
pub struct Status {
    #[serde(flatten)]
    browsers: BTreeMap<Browser, Entry>,
    /// The helper is there and fits this Prep.
    helper: bool,
    listening: bool,
    pairings: Vec<Pairing>,
}

impl Status {
    /// For the diagnostics: states and counts only.
    pub fn summary(&self) -> String {
        let tested = self.pairings.iter().filter(|p| p.tested_at.is_some()).count();
        let versions: Vec<&str> = self.pairings.iter().filter_map(|p| p.version.as_deref()).collect();
        format!(
            "Entries: {:?}. Helper ready: {}, listening: {}\nApproved: {}, tested: {}, extension versions: {}",
            self.browsers,
            self.helper,
            self.listening,
            self.pairings.len(),
            tested,
            versions.join(" ")
        )
    }
}

#[tauri::command]
pub async fn browser_status(app: AppHandle, window: WebviewWindow) -> Result<Status, String> {
    main_only(&window)?;
    off_main(&app, |app| {
        let setup = setup(app)?;
        let chosen = setup.chosen();
        // Opera's only place is Chrome's: that alone doesn't mean Opera is set up.
        let entry = |b| match setup.entry(b) {
            Entry::Ours if !chosen.contains(&b) => Entry::Missing,
            found => found,
        };
        Ok(Status {
            browsers: BROWSERS.into_iter().map(|b| (b, entry(b))).collect(),
            helper: setup.is_complete(&extension_ids()),
            listening: state(app).listening.load(Ordering::SeqCst),
            pairings: browser::pairings(&state(app).conn)?,
        })
    })
    .await
}

/// Let a browser find Prep; also to repair it.
#[tauri::command]
pub async fn connect_browser(app: AppHandle, window: WebviewWindow, browser: Browser) -> Result<(), String> {
    main_only(&window)?;
    off_main(&app, move |app| {
        if extension_ids().is_empty() {
            return Err("The browser extension isn't out yet.".into());
        }
        let setup = setup(app)?;
        install(&setup)?;
        setup.register(browser)?;
        listen(app, &setup);
        Ok(())
    })
    .await
}

/// Take Prep out of a browser. With the last one, nothing can connect again
/// before it is approved anew.
#[tauri::command]
pub async fn remove_browser(app: AppHandle, window: WebviewWindow, browser: Browser) -> Result<(), String> {
    main_only(&window)?;
    off_main(&app, move |app| {
        let setup = setup(app)?;
        setup.unregister(browser)?;
        if !setup.in_use() {
            let s = state(app);
            for pairing in browser::pairings(&s.conn)? {
                browser::unpair(&s.conn, &s.store, &pairing.id)?;
            }
        }
        Ok(())
    })
    .await
}

/// Disconnect one approved browser. What it sent stays.
#[tauri::command]
pub async fn disconnect_browser(app: AppHandle, window: WebviewWindow, id: String) -> Result<(), String> {
    main_only(&window)?;
    off_main(&app, move |app| browser::unpair(&state(app).conn, &state(app).store, &id)).await
}

#[derive(Serialize)]
pub struct News {
    question: Option<Question>,
    show: bool,
}

/// What the extension wants of the window, after "browser-news" and when the
/// page has loaded. Web imports are shown once.
#[tauri::command]
pub fn browser_news(app: AppHandle, window: WebviewWindow) -> Result<News, String> {
    main_only(&window)?;
    let s = state(&app);
    Ok(News { question: s.approvals.question(), show: s.show.swap(false, Ordering::SeqCst) })
}

#[tauri::command]
pub fn answer_browser(app: AppHandle, window: WebviewWindow, id: String, yes: bool) -> Result<(), String> {
    main_only(&window)?;
    state(&app).approvals.answer(&id, yes)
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
