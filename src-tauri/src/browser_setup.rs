//! Putting the helper where the browsers find it, for this user only
//! (docs/EXTENSION.md, "Setup, updates, removal").
//!
//! The browsers start a copy in the data folder, never the installed file: an
//! update can replace that one while the copy runs. An entry of a browser is
//! changed or removed only when it points into that folder.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use prep_bridge::{Config, CONFIG_FILE};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value as Json};
use sha2::{Digest, Sha256};

use crate::imports::hex;

/// The direct install. Never change its id. A store's version would have one
/// of its own, to be added here before that version is published.
const RELEASED: &[&str] = &["adfppfenohabmlggapmmipkjefbianma"];
/// From a throwaway key whose private half was never kept. Development only.
const DEVELOPMENT: &str = "dbchnhnoknlbhiabfkbbhcbdanmeemaa";

pub fn extension_ids() -> Vec<String> {
    let dev = cfg!(debug_assertions).then_some(DEVELOPMENT);
    RELEASED.iter().copied().chain(dev).map(String::from).collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Browser {
    Chrome,
    Edge,
    Brave,
    Vivaldi,
    Opera,
    Chromium,
}

pub const BROWSERS: [Browser; 6] =
    [Browser::Chrome, Browser::Edge, Browser::Brave, Browser::Vivaldi, Browser::Opera, Browser::Chromium];

/// Where a browser may look for helpers: under these names in the registry,
/// or in the user's folder on macOS. Only Chrome's and Edge's are from their
/// makers' pages. For the others, sources differ on whether they look in a
/// place of their own or in Chrome's, so they get both. Not tested.
/// windows/hooks.nsh has the Windows ones too.
fn places(browser: Browser) -> &'static [&'static str] {
    if cfg!(windows) {
        match browser {
            Browser::Chrome => &[r"Google\Chrome"],
            Browser::Edge => &[r"Microsoft\Edge"],
            Browser::Brave => &[r"BraveSoftware\Brave-Browser", r"Google\Chrome"],
            Browser::Vivaldi => &["Vivaldi", r"Google\Chrome"],
            Browser::Opera => &[r"Google\Chrome"],
            Browser::Chromium => &["Chromium"],
        }
    } else {
        match browser {
            Browser::Chrome => &["Google/Chrome"],
            Browser::Edge => &["Microsoft Edge"],
            Browser::Brave => &["BraveSoftware/Brave-Browser", "Google/Chrome"],
            Browser::Vivaldi => &["Vivaldi", "Google/Chrome"],
            Browser::Opera => &["Google/Chrome"],
            Browser::Chromium => &["Chromium"],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Entry {
    Missing,
    Ours,
    /// Something else has this name. It is left alone.
    Other,
}

pub struct Setup {
    /// `browser/` in the app's data folder.
    pub dir: PathBuf,
    /// The helper's name for the browsers: the app's identifier.
    pub host: String,
    /// Where the browsers' entries are: a key under HKCU, or a folder.
    pub entries: PathBuf,
}

fn why(what: &str) -> impl Fn(io::Error) -> String + '_ {
    move |e| format!("Could not {what}: {e}")
}

/// Write-then-rename, so a browser never reads half a file.
fn write_whole(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if fs::read(path).is_ok_and(|old| old == bytes) {
        return Ok(());
    }
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, bytes)?;
    fs::rename(&tmp, path)
}

impl Setup {
    /// Where Prep listens. The same at each start, and another for each user
    /// and identifier.
    pub fn ipc_name(&self) -> String {
        if cfg!(windows) {
            let hash = hex(&Sha256::digest(self.dir.to_string_lossy().as_bytes()));
            format!("{}-{}", self.host, &hash[..16])
        } else {
            // Short: macOS allows about 100 bytes.
            self.dir.join("ipc/s").display().to_string()
        }
    }

    fn copies(&self) -> PathBuf {
        self.dir.join("host")
    }

    pub fn manifest(&self) -> PathBuf {
        self.dir.join(format!("{}.json", self.host))
    }

    /// Copy the helper that came with this Prep and write what it and the
    /// browsers read. Run again, it changes only what is different.
    pub fn install(&self, bundled: &Path, app: &Path, extensions: &[String]) -> Result<(), String> {
        let program = fs::read(bundled).map_err(|_| "Prep's helper is missing. Install Prep again.".to_string())?;
        let version = hex(&Sha256::digest(&program))[..16].to_owned();
        let folder = self.copies().join(&version);
        let copy = folder.join(format!("prep-bridge{}", std::env::consts::EXE_SUFFIX));
        fs::create_dir_all(&folder).map_err(why("make the helper's folder"))?;
        // Also when it was changed since.
        if !fs::read(&copy).is_ok_and(|old| old == program) {
            let tmp = folder.join("prep-bridge.tmp");
            // fs::copy keeps it executable.
            fs::copy(bundled, &tmp).and_then(|_| fs::rename(&tmp, &copy)).map_err(why("copy the helper"))?;
        }
        let config = Config { app: app.into(), ipc: self.ipc_name(), extensions: extensions.to_vec() };
        let config = serde_json::to_vec_pretty(&config).map_err(|e| e.to_string())?;
        write_whole(&folder.join(CONFIG_FILE), &config).map_err(why("write the helper's settings"))?;
        let manifest = json!({
            "name": self.host,
            "description": "Connects Prep's browser extension to Prep",
            "path": copy,
            "type": "stdio",
            "allowed_origins": extensions.iter().map(|id| format!("chrome-extension://{id}/")).collect::<Vec<_>>(),
        });
        let manifest = serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?;
        write_whole(&self.manifest(), &manifest).map_err(why("write the helper's description"))?;
        self.remove_copies(Some(&version));
        Ok(())
    }

    /// Delete the copies, except `keep`. On Windows one that runs stays, and
    /// goes another time.
    fn remove_copies(&self, keep: Option<&str>) {
        for old in fs::read_dir(self.copies()).into_iter().flatten().flatten() {
            if keep.is_none_or(|keep| old.file_name() != *keep) {
                let _ = fs::remove_dir_all(old.path());
            }
        }
    }

    fn chosen_file(&self) -> PathBuf {
        self.dir.join("browsers.json")
    }

    /// The browsers the user set up. Installing Prep by hand runs the old
    /// uninstaller, which takes their entries: these are put back at start.
    pub fn chosen(&self) -> Vec<Browser> {
        fs::read(self.chosen_file()).ok().and_then(|json| serde_json::from_slice(&json).ok()).unwrap_or_default()
    }

    fn choose(&self, browser: Browser, on: bool) -> Result<(), String> {
        let mut chosen = self.chosen();
        chosen.retain(|b| *b != browser);
        if on {
            chosen.push(browser);
        }
        let json = serde_json::to_vec(&chosen).map_err(|e| e.to_string())?;
        fs::create_dir_all(&self.dir)
            .and_then(|()| write_whole(&self.chosen_file(), &json))
            .map_err(why("remember the browser"))
    }

    /// Whether a browser is set up, so an installed helper is kept current.
    pub fn in_use(&self) -> bool {
        !self.chosen().is_empty() || BROWSERS.iter().any(|b| self.entry(*b) == Entry::Ours)
    }

    /// All of a browser's places together.
    pub fn entry(&self, browser: Browser) -> Entry {
        let all: Vec<Entry> = places(browser).iter().map(|place| self.entry_at(place)).collect();
        if all.contains(&Entry::Other) {
            Entry::Other
        } else if all.contains(&Entry::Missing) {
            Entry::Missing
        } else {
            Entry::Ours
        }
    }

    /// Let a browser find the helper. Needs [`Setup::install`] first.
    pub fn register(&self, browser: Browser) -> Result<(), String> {
        if self.entry(browser) == Entry::Other {
            return Err("Another program uses this entry in the browser. Prep left it as it is.".into());
        }
        for place in places(browser) {
            self.write_entry(place).map_err(|e| format!("Could not add Prep to the browser: {e}"))?;
        }
        self.choose(browser, true)
    }

    /// Remove our entry, and the helper with the last one.
    pub fn unregister(&self, browser: Browser) -> Result<(), String> {
        // First, so that a start in between doesn't bring it back.
        self.choose(browser, false)?;
        let others = self.chosen();
        for place in places(browser) {
            // Another browser that is set up may find the helper there too.
            let shared = others.iter().any(|other| places(*other).contains(place));
            if !shared && self.entry_at(place) == Entry::Ours {
                self.delete_entry(place).map_err(|e| format!("Could not remove Prep from the browser: {e}"))?;
            }
        }
        if !self.in_use() {
            self.remove_copies(None);
            let _ = fs::remove_file(self.manifest());
            let _ = fs::remove_file(self.chosen_file());
        }
        Ok(())
    }

    /// Whether the helper's description names a program that is there and
    /// lets exactly these extensions in.
    pub fn is_complete(&self, extensions: &[String]) -> bool {
        let Some(found) = fs::read(self.manifest()).ok().and_then(|m| serde_json::from_slice::<Json>(&m).ok()) else {
            return false;
        };
        let program = Path::new(found["path"].as_str().unwrap_or_default());
        program.starts_with(self.copies())
            && program.is_file()
            && Config::read(&program.with_file_name(CONFIG_FILE))
                .is_ok_and(|c| c.extensions == extensions && c.ipc == self.ipc_name() && c.app.is_file())
    }
}

#[cfg(windows)]
impl Setup {
    fn key(&self, place: &str) -> String {
        format!(r"{}\{place}\NativeMessagingHosts\{}", self.entries.display(), self.host)
    }

    fn entry_at(&self, place: &str) -> Entry {
        let Ok(key) = windows_registry::CURRENT_USER.open(self.key(place)) else { return Entry::Missing };
        match key.get_string("") {
            Ok(path) if Path::new(&path) == self.manifest() => Entry::Ours,
            _ => Entry::Other,
        }
    }

    fn write_entry(&self, place: &str) -> Result<(), String> {
        let path = self.manifest();
        let path = path.to_str().ok_or("the folder's name can't be used")?;
        let key = windows_registry::CURRENT_USER.create(self.key(place)).map_err(|e| e.to_string())?;
        key.set_string("", path).map_err(|e| e.to_string())
    }

    fn delete_entry(&self, place: &str) -> Result<(), String> {
        // Only our own key. The ones above it can be other programs'.
        windows_registry::CURRENT_USER.remove_tree(self.key(place)).map_err(|e| e.to_string())
    }
}

#[cfg(not(windows))]
impl Setup {
    /// These browsers want the description itself in a folder of theirs.
    fn file(&self, place: &str) -> PathBuf {
        self.entries.join(place).join("NativeMessagingHosts").join(format!("{}.json", self.host))
    }

    fn entry_at(&self, place: &str) -> Entry {
        let Ok(found) = fs::read(self.file(place)) else {
            return if self.file(place).symlink_metadata().is_ok() { Entry::Other } else { Entry::Missing };
        };
        let path = serde_json::from_slice::<Json>(&found).ok().and_then(|m| Some(PathBuf::from(m["path"].as_str()?)));
        if path.is_some_and(|p| p.starts_with(self.copies())) { Entry::Ours } else { Entry::Other }
    }

    fn write_entry(&self, place: &str) -> Result<(), String> {
        let file = self.file(place);
        let write = || {
            fs::create_dir_all(file.parent().unwrap_or(&self.entries))?;
            write_whole(&file, &fs::read(self.manifest())?)
        };
        write().map_err(|e: io::Error| e.to_string())
    }

    fn delete_entry(&self, place: &str) -> Result<(), String> {
        fs::remove_file(self.file(place)).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A setup of its own. On Windows its entries are in the real registry,
    /// but under a key no browser reads.
    struct Test(Setup, PathBuf);

    impl Test {
        fn new() -> Self {
            let id = uuid::Uuid::new_v4().to_string();
            let root = std::env::temp_dir().join(format!("prep-setup-{id}"));
            fs::create_dir_all(&root).unwrap();
            fs::write(root.join("bundled"), "one").unwrap();
            fs::write(root.join("prep"), "app").unwrap();
            let entries = if cfg!(windows) { format!(r"Software\com.gaggi32.prep.test-{id}").into() } else { root.join("entries") };
            let setup = Setup { dir: root.join("data/browser"), host: "com.gaggi32.prep.test".into(), entries };
            Self(setup, root)
        }

        fn install(&self) {
            self.0.install(&self.1.join("bundled"), &self.1.join("prep"), &ids()).unwrap();
        }

        fn copies(&self) -> usize {
            fs::read_dir(self.0.copies()).map_or(0, |d| d.count())
        }

        /// As if another program had our name.
        fn put_other(&self, browser: Browser) {
            #[cfg(windows)]
            {
                let key = windows_registry::CURRENT_USER.create(self.0.key(places(browser)[0])).unwrap();
                key.set_string("", r"C:\other\host.json").unwrap();
            }
            #[cfg(not(windows))]
            {
                let file = self.0.file(places(browser)[0]);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                fs::write(file, r#"{"path":"/other/host"}"#).unwrap();
            }
        }
    }

    impl Drop for Test {
        fn drop(&mut self) {
            #[cfg(windows)]
            let _ = windows_registry::CURRENT_USER.remove_tree(self.0.entries.to_str().unwrap());
            let _ = fs::remove_dir_all(&self.1);
        }
    }

    fn ids() -> Vec<String> {
        vec!["abcdefghijklmnopabcdefghijklmnop".into()]
    }

    #[test]
    fn setting_up_and_removing_leaves_nothing() {
        let t = Test::new();
        assert!(!t.0.is_complete(&ids()) && !t.0.in_use());
        t.install();
        assert!(t.0.is_complete(&ids()) && !t.0.is_complete(&[]));
        for browser in [Browser::Chrome, Browser::Edge] {
            assert_eq!(t.0.entry(browser), Entry::Missing);
            t.0.register(browser).unwrap();
            t.0.register(browser).unwrap();
            assert_eq!(t.0.entry(browser), Entry::Ours);
        }
        t.0.unregister(Browser::Chrome).unwrap();
        assert_eq!((t.0.entry(Browser::Chrome), t.0.entry(Browser::Edge)), (Entry::Missing, Entry::Ours));
        assert!(t.0.is_complete(&ids()), "Edge still needs it");
        t.0.unregister(Browser::Edge).unwrap();
        t.0.unregister(Browser::Edge).unwrap();
        assert!(!t.0.in_use() && t.copies() == 0 && !t.0.manifest().exists());
    }

    #[test]
    fn an_entry_the_uninstaller_took_can_be_put_back() {
        let t = Test::new();
        t.install();
        t.0.register(Browser::Edge).unwrap();
        t.0.delete_entry(places(Browser::Edge)[0]).unwrap();
        assert_eq!(t.0.entry(Browser::Edge), Entry::Missing);
        assert!(t.0.in_use() && t.0.chosen() == [Browser::Edge]);
        // Removed by the user, it doesn't come back.
        t.0.unregister(Browser::Edge).unwrap();
        assert!(!t.0.in_use() && t.0.chosen().is_empty());
    }

    #[test]
    fn removing_one_browser_never_disconnects_another() {
        let t = Test::new();
        t.install();
        for browser in [Browser::Chrome, Browser::Brave, Browser::Opera] {
            t.0.register(browser).unwrap();
        }
        t.0.unregister(Browser::Chrome).unwrap();
        assert_eq!((t.0.entry(Browser::Brave), t.0.entry(Browser::Opera)), (Entry::Ours, Entry::Ours));
        t.0.unregister(Browser::Brave).unwrap();
        assert_eq!((t.0.entry(Browser::Brave), t.0.entry(Browser::Opera)), (Entry::Missing, Entry::Ours));
        assert!(t.0.is_complete(&ids()));
        t.0.unregister(Browser::Opera).unwrap();
        assert!(!t.0.in_use() && t.copies() == 0);
        // The uninstaller knows all the places.
        #[cfg(windows)]
        for place in BROWSERS.into_iter().flat_map(places) {
            let line = format!("PREP_REMOVE_ENTRY \"{place}\"");
            assert!(include_str!("../windows/hooks.nsh").contains(&line), "{place}");
        }
    }

    #[test]
    fn another_programs_entry_is_left_alone() {
        let t = Test::new();
        t.install();
        t.put_other(Browser::Edge);
        assert_eq!(t.0.entry(Browser::Edge), Entry::Other);
        assert!(t.0.register(Browser::Edge).unwrap_err().contains("Another program"));
        t.0.unregister(Browser::Edge).unwrap();
        assert_eq!(t.0.entry(Browser::Edge), Entry::Other);
    }

    #[test]
    fn a_new_or_damaged_helper_is_copied_again() {
        let t = Test::new();
        t.install();
        fs::write(t.1.join("bundled"), "two").unwrap();
        t.install();
        assert_eq!(t.copies(), 1, "the old one is gone");
        let found: Json = serde_json::from_slice(&fs::read(t.0.manifest()).unwrap()).unwrap();
        let program = PathBuf::from(found["path"].as_str().unwrap());
        assert_eq!(fs::read(&program).unwrap(), b"two");
        fs::write(&program, "changed").unwrap();
        t.install();
        assert_eq!(fs::read(&program).unwrap(), b"two");
        fs::remove_file(&program).unwrap();
        assert!(!t.0.is_complete(&ids()));
        // Prep was moved.
        t.install();
        fs::remove_file(t.1.join("prep")).unwrap();
        assert!(!t.0.is_complete(&ids()));
        fs::remove_file(t.1.join("bundled")).unwrap();
        assert!(t.0.install(&t.1.join("bundled"), &t.1.join("prep"), &ids()).unwrap_err().contains("missing"));
    }

    #[test]
    fn each_setup_listens_somewhere_else() {
        let (a, b) = (Test::new(), Test::new());
        assert_ne!(a.0.ipc_name(), b.0.ipc_name());
        assert_eq!(a.0.ipc_name(), a.0.ipc_name());
    }

    #[test]
    fn only_real_ids_are_let_in() {
        assert!(RELEASED.iter().chain([&DEVELOPMENT]).all(|id| prep_bridge::is_extension_id(id)));
        assert!(!RELEASED.contains(&DEVELOPMENT));
    }
}
