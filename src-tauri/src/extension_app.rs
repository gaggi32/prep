//! Setting up the extension: which browsers there are, its direct install from
//! GitHub (extension_release.rs), and what can be told when something fails.
//! All commands are the main window's. None takes a path or an address.

use std::collections::BTreeMap;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value as Json;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_opener::OpenerExt;

use crate::browser_setup::{Browser, BROWSERS};
use crate::extension_release::{versions, Fit, Folder, Installed, Release, MAX_INFO, MAX_ZIP, RELEASE_KEY};
use crate::settings::is_version;
use crate::{browser_app, main_only, off_main, release_notes, release_version, AppState};

const RELEASES: &str = "https://api.github.com/repos/gaggi32/prep-extension/releases?per_page=20";
const DOWNLOADS: &str = "https://github.com/gaggi32/prep-extension/releases/download";
const NOT_OUT: &str = "The browser extension isn't out yet.";

/// Two installs at once would use the same folders.
static CHANGING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

pub fn folder(app: &AppHandle) -> Result<Folder, String> {
    app.path().app_data_dir().map(|d| Folder::new(d.join("browser"))).map_err(|e| e.to_string())
}

fn prep_version(app: &AppHandle) -> String {
    app.package_info().version.to_string()
}

// ---- the browsers -----------------------------------------------------------------

#[cfg(windows)]
fn is_installed(browser: Browser) -> bool {
    let exe = match browser {
        Browser::Chrome => "chrome.exe",
        Browser::Edge => "msedge.exe",
        Browser::Brave => "brave.exe",
        Browser::Vivaldi => "vivaldi.exe",
        Browser::Opera => "opera.exe",
        // It has Chrome's name, so only its entry below tells.
        Browser::Chromium => "",
    };
    let key = format!(r"Software\Microsoft\Windows\CurrentVersion\App Paths\{exe}");
    // Some, such as Opera, are only in the list for choosing a default one.
    let name = match browser {
        Browser::Chrome => "google chrome",
        Browser::Edge => "microsoft edge",
        Browser::Brave => "brave",
        Browser::Vivaldi => "vivaldi",
        Browser::Opera => "opera",
        Browser::Chromium => "chromium",
    };
    [windows_registry::CURRENT_USER, windows_registry::LOCAL_MACHINE].iter().any(|root| {
        let listed = || {
            let list = root.open(r"Software\Clients\StartMenuInternet").ok()?;
            let found = list.keys().ok()?.any(|key| key.to_lowercase().starts_with(name));
            Some(found)
        };
        (!exe.is_empty() && root.open(&key).is_ok()) || listed() == Some(true)
    })
}

/// Rules set by a school or company that can stop the extension or the
/// helper. Finding one doesn't mean that it does.
#[cfg(windows)]
fn is_managed(browser: Browser) -> bool {
    let key = match browser {
        Browser::Chrome => r"Software\Policies\Google\Chrome",
        Browser::Edge => r"Software\Policies\Microsoft\Edge",
        Browser::Brave => r"Software\Policies\BraveSoftware\Brave",
        Browser::Vivaldi => r"Software\Policies\Vivaldi",
        Browser::Opera => r"Software\Policies\Opera Software\Opera",
        Browser::Chromium => r"Software\Policies\Chromium",
    };
    let roots = [windows_registry::LOCAL_MACHINE, windows_registry::CURRENT_USER];
    roots.iter().filter_map(|root| root.open(key).ok()).any(|rules| {
        let lists = ["NativeMessagingBlocklist", "ExtensionInstallBlocklist"];
        lists.iter().any(|list| rules.open(list).is_ok())
            || rules.get_u32("NativeMessagingUserLevelHosts").is_ok_and(|on| on == 0)
            || rules.get_string("ExtensionSettings").is_ok()
            || rules.get_u32("ExtensionDeveloperModeSettings").is_ok_and(|mode| mode == 1)
    })
}

#[cfg(not(windows))]
fn is_installed(browser: Browser) -> bool {
    let name = match browser {
        Browser::Chrome => "Google Chrome.app",
        Browser::Edge => "Microsoft Edge.app",
        Browser::Brave => "Brave Browser.app",
        Browser::Vivaldi => "Vivaldi.app",
        Browser::Opera => "Opera.app",
        Browser::Chromium => "Chromium.app",
    };
    let home = std::env::var_os("HOME").map(|home| std::path::Path::new(&home).join("Applications").join(name));
    std::path::Path::new("/Applications").join(name).exists() || home.is_some_and(|path| path.exists())
}

/// Not looked up here: the guide says where to look.
#[cfg(not(windows))]
fn is_managed(_browser: Browser) -> bool {
    false
}

#[derive(Serialize)]
pub struct Found {
    installed: bool,
    managed: bool,
}

impl Found {
    fn look(browser: Browser) -> Self {
        Self { installed: is_installed(browser), managed: is_managed(browser) }
    }
}

#[derive(Serialize)]
pub struct Extension {
    #[serde(flatten)]
    browsers: BTreeMap<Browser, Found>,
    folder: Installed,
    /// It can be downloaded: there is a key to check it with.
    available: bool,
}

#[tauri::command]
pub async fn extension_status(app: AppHandle, window: WebviewWindow) -> Result<Extension, String> {
    main_only(&window)?;
    off_main(&app, |app| {
        Ok(Extension {
            browsers: BROWSERS.into_iter().map(|b| (b, Found::look(b))).collect(),
            folder: folder(app)?.installed(),
            available: RELEASE_KEY.is_some(),
        })
    })
    .await
}

// ---- its releases ------------------------------------------------------------------

/// At most `max` bytes, whatever the answer says about its length.
async fn download(app: &AppHandle, url: &str, max: u64, seconds: u64) -> Result<Vec<u8>, String> {
    const OFFLINE: &str = "Could not download from GitHub. Check the internet connection and try again.";
    let http = app.state::<AppState>().http.clone();
    let request = http.get(url).timeout(Duration::from_secs(seconds));
    let mut response = request.send().await.map_err(|_| OFFLINE)?;
    match response.status() {
        s if s.is_success() => {}
        reqwest::StatusCode::NOT_FOUND => return Err("GitHub has no such release of the extension.".into()),
        reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::TOO_MANY_REQUESTS => {
            return Err("GitHub wants a pause. Try again in an hour.".into())
        }
        s => return Err(format!("GitHub answered {}.", s.as_u16())),
    }
    let mut data = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| OFFLINE)? {
        if data.len() as u64 + chunk.len() as u64 > max {
            return Err("The download is larger than it should be, so it was stopped.".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

async fn release_list(app: &AppHandle) -> Result<Json, String> {
    let list = download(app, RELEASES, 4 * 1024 * 1024, 15).await?;
    serde_json::from_slice(&list).map_err(|_| "GitHub's answer can't be read.".into())
}

/// A release's description, checked with the key.
async fn release(app: &AppHandle, version: &str) -> Result<Release, String> {
    let key = RELEASE_KEY.ok_or(NOT_OUT)?;
    let json = download(app, &format!("{DOWNLOADS}/v{version}/release.json"), MAX_INFO, 15).await?;
    let signature = download(app, &format!("{DOWNLOADS}/v{version}/release.json.minisig"), MAX_INFO, 15).await?;
    Release::read(&json, &String::from_utf8_lossy(&signature), key, version)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    /// The newest that works with this Prep.
    version: Option<String>,
    newer: bool,
    notes: String,
    new_permissions: Vec<String>,
    /// There is a newer one, but it needs a newer Prep.
    update_prep: bool,
    /// There is no release at all.
    unreleased: bool,
}

/// Look for the newest release that fits. Changes nothing.
#[tauri::command]
pub async fn check_extension(app: AppHandle, window: WebviewWindow) -> Result<Offer, String> {
    main_only(&window)?;
    if RELEASE_KEY.is_none() {
        return Err(NOT_OUT.into());
    }
    let list = release_list(&app).await?;
    let folder = folder(&app)?;
    let there = folder.installed().version;
    let found = versions(&list);
    let mut offer = Offer {
        version: None,
        newer: false,
        notes: String::new(),
        new_permissions: vec![],
        update_prep: false,
        unreleased: found.is_empty(),
    };
    // Not through all of them: each takes two downloads.
    for version in found.into_iter().take(5) {
        // One that isn't genuine ends the search. An older one isn't taken
        // in its place, or breaking the newest would be a way to downgrade.
        let found = release(&app, &version).await?;
        match found.fit(&prep_version(&app)) {
            Fit::UpdatePrep => offer.update_prep = true,
            Fit::TooOld => break,
            Fit::Fits => {
                let is_it = |r: &&Json| release_version(r).is_some_and(|v| v == version);
                let entry = list.as_array().into_iter().flatten().find(is_it);
                offer.notes = entry.and_then(release_notes).unwrap_or_default();
                offer.new_permissions = folder.new_permissions(&found);
                offer.newer = crate::parse_version(&version) > there.as_deref().and_then(crate::parse_version);
                offer.version = Some(version);
                break;
            }
        }
    }
    Ok(offer)
}

/// Download, check and install this version, which the user was shown.
#[tauri::command]
pub async fn install_extension(app: AppHandle, window: WebviewWindow, version: String) -> Result<Installed, String> {
    main_only(&window)?;
    if !is_version(&version) {
        return Err("Not a version".into());
    }
    let _changing = CHANGING.lock().await;
    let found = release(&app, &version).await?;
    if found.fit(&prep_version(&app)) != Fit::Fits {
        return Err("This version of the extension doesn't work with this Prep. Update Prep first.".into());
    }
    let zip = download(&app, &format!("{DOWNLOADS}/v{version}/{}", found.zip), found.size.min(MAX_ZIP), 120).await?;
    off_main(&app, move |app| {
        let folder = folder(app)?;
        folder.install(&found, &zip)?;
        Ok(folder.installed())
    })
    .await
}

#[tauri::command]
pub async fn restore_extension(app: AppHandle, window: WebviewWindow) -> Result<Installed, String> {
    main_only(&window)?;
    let _changing = CHANGING.lock().await;
    off_main(&app, |app| {
        let folder = folder(app)?;
        folder.restore()?;
        Ok(folder.installed())
    })
    .await
}

/// Delete the downloaded extension. The browser's entry for it is the user's
/// to remove, which the guide explains.
#[tauri::command]
pub async fn delete_extension(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    main_only(&window)?;
    let _changing = CHANGING.lock().await;
    off_main(&app, |app| folder(app)?.remove_all()).await
}

/// Show the folder to choose in the browser, selected in the one it is in.
#[tauri::command]
pub async fn show_extension_folder(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    main_only(&window)?;
    off_main(&app, |app| {
        let path = folder(app)?.path();
        if !path.is_dir() {
            return Err("The extension's folder is missing. Download it again.".into());
        }
        app.opener().reveal_item_in_dir(path).map_err(|_| "Could not open the folder.".into())
    })
    .await
}

// ---- when something fails ------------------------------------------------------------

/// Versions, states and counts: no names, paths, addresses or content.
#[tauri::command]
pub async fn extension_diagnostics(app: AppHandle, window: WebviewWindow) -> Result<String, String> {
    main_only(&window)?;
    let status = browser_app::browser_status(app.clone(), window).await?;
    off_main(&app, move |app| {
        let yes = |b: bool| if b { "yes" } else { "no" };
        let browser = |b: Browser| {
            let found = Found::look(b);
            format!("installed {}, rules found {}", yes(found.installed), yes(found.managed))
        };
        let folder = folder(app)?.installed();
        Ok([
            format!("Prep {} on {} ({})", prep_version(app), std::env::consts::OS, std::env::consts::ARCH),
            format!("Protocols {}-{}", crate::browser::PROTOCOLS.0, crate::browser::PROTOCOLS.1),
            BROWSERS.map(|b| format!("{b:?}: {}", browser(b))).join("\n"),
            status.summary(),
            format!(
                "Direct install: version {}, earlier version {}, broken {}",
                folder.version.as_deref().unwrap_or("none"),
                folder.previous.as_deref().unwrap_or("none"),
                yes(folder.broken)
            ),
            format!("Known extensions: {}, release key: {}", crate::browser_setup::extension_ids().len(), yes(RELEASE_KEY.is_some())),
        ]
        .join("\n"))
    })
    .await
}
