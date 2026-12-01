//! Web imports: what was found on websites (site.rs), until the user adds it to
//! a pack or deletes it (docs/SITES.md).
//!
//! Nothing that comes in is trusted. A file is only listed once its size and
//! content are right. Names on disk are made here.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Url;
use uuid::Uuid;

use crate::extract::extract;
use crate::materials;
use crate::packs::{extension, MAX_READ};

/// What all imports may take together.
pub const MAX_STORE: u64 = 2 * 1024 * 1024 * 1024;
const MAX_TITLE: usize = 300;
const MAX_URL: usize = 2000;

/// What went wrong: src/lib/site/core/protocol.ts has the texts.
pub type Code = &'static str;

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub title: String,
    pub url: String,
}

/// What comes with a file's content.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Found {
    pub name: String,
    pub kind: String,
    pub source: Source,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Import {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub source_title: String,
    pub source_url: String,
    /// Milliseconds since 1970.
    pub at: i64,
}

pub struct Store {
    dir: PathBuf,
    conn: Arc<Mutex<Connection>>,
    /// Held while files change.
    lock: Mutex<()>,
    max: u64,
}

fn io_code(e: &io::Error) -> Code {
    match e.kind() {
        io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => "disk_full",
        _ => "internal",
    }
}

fn failed(e: io::Error) -> Code {
    io_code(&e)
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |t| t.as_millis() as i64)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// One line without control characters, at most `max` long.
fn one_line(text: &str, max: usize) -> String {
    let clean: String = text.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    clean.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

/// Whether a parameter's name looks like it holds a secret.
fn is_secret(name: &str) -> bool {
    let name: String = name.to_lowercase().chars().filter(|c| c.is_alphanumeric()).collect();
    let part = ["token", "session", "sesskey", "secret", "password", "passwd", "signature", "credential", "ticket", "apikey", "jwt"];
    let whole = ["sid", "key", "auth", "code", "sig", "state", "pwd", "pass", "authorization"];
    part.iter().any(|p| name.contains(p)) || whole.contains(&name.as_str()) || name.ends_with("sid")
}

/// A web address without what could be a secret; "" when it isn't one. The
/// page does this too, but isn't relied on.
pub fn clean_url(url: &str) -> String {
    let Some(mut url) = Url::parse(url).ok().filter(|u| matches!(u.scheme(), "http" | "https")) else {
        return String::new();
    };
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_fragment(None);
    // Such as ";jsessionid=…" in the path.
    if let Some((path, _)) = url.path().to_owned().split_once(';') {
        url.set_path(path);
    }
    let kept: Vec<(String, String)> = url.query_pairs().into_owned().filter(|(name, _)| !is_secret(name)).collect();
    url.set_query(None);
    if !kept.is_empty() {
        url.query_pairs_mut().extend_pairs(kept);
    }
    let url = String::from(url);
    // Cut off, it would be another address.
    if url.len() > MAX_URL { String::new() } else { url }
}

/// A safe file name that ends as its kind does.
fn file_name(name: &str, kind: &str) -> String {
    let name = materials::plain_name(&one_line(name, 120));
    if extension(Path::new(&name)) == kind {
        return name;
    }
    materials::plain_name(&format!("{name}.{kind}"))
}

/// Whether the content is what its kind says. A sign-in page saved as a PDF
/// is not.
fn check_content(path: &Path, kind: &str) -> Result<(), Code> {
    let mut start = Vec::new();
    File::open(path).and_then(|f| f.take(1024).read_to_end(&mut start)).map_err(failed)?;
    let right = match kind {
        // Readers allow a few bytes before it.
        "pdf" => start.windows(5).any(|w| w == b"%PDF-"),
        "png" => start.starts_with(b"\x89PNG\r\n\x1a\n"),
        "jpg" | "jpeg" => start.starts_with(&[0xff, 0xd8, 0xff]),
        "txt" | "md" => fs::read(path).map_err(failed).map(|all| !all.contains(&0) && std::str::from_utf8(&all).is_ok())?,
        "docx" | "pptx" => {
            let file = File::open(path).map_err(failed)?;
            extract(kind, BufReader::new(file)).is_ok()
        }
        _ => return Err("unsupported_type"),
    };
    if right { Ok(()) } else { Err("type_mismatch") }
}

impl Store {
    pub fn new(dir: PathBuf, conn: Arc<Mutex<Connection>>) -> Self {
        Self { dir, conn, lock: Mutex::new(()), max: MAX_STORE }
    }

    fn db(&self) -> Result<MutexGuard<'_, Connection>, Code> {
        self.conn.lock().map_err(|_| "internal")
    }

    fn guard(&self) -> Result<MutexGuard<'_, ()>, Code> {
        self.lock.lock().map_err(|_| "internal")
    }

    fn folder(&self, id: &str) -> PathBuf {
        self.dir.join("files").join(id)
    }

    /// Check a file and list it. Returns its id; the same file is kept once.
    pub fn save(&self, found: &Found, data: &[u8]) -> Result<String, Code> {
        let _guard = self.guard()?;
        if !materials::TYPES.contains(&found.kind.as_str()) {
            return Err("unsupported_type");
        }
        let size = data.len() as u64;
        if size > MAX_READ {
            return Err("too_large");
        }
        if size == 0 || found.name.len() > 1000 || found.source.title.len() > 4000 || found.source.url.len() > 8000 {
            return Err("bad_message");
        }
        let hash = hex(&Sha256::digest(data));
        let same: Option<String> = self
            .db()?
            .query_row("SELECT id FROM imports WHERE sha256 = ?1 AND kind = ?2", [&hash, &found.kind], |r| r.get(0))
            .optional()
            .map_err(|_| "internal")?;
        if let Some(id) = same {
            return Ok(id);
        }
        if self.used()?.saturating_add(size) > self.max {
            return Err("store_full");
        }

        let id = Uuid::new_v4().to_string();
        let name = file_name(&found.name, &found.kind);
        let folder = self.folder(&id);
        let path = folder.join(&name);
        let written = || {
            fs::create_dir_all(&folder)?;
            let mut file = File::create_new(&path)?;
            file.write_all(data)?;
            file.sync_all()
        };
        let listed = written()
            .map_err(failed)
            .and_then(|()| check_content(&path, &found.kind))
            .and_then(|()| self.list_new(found, &id, &name, size, &hash));
        if let Err(code) = listed {
            // What stays after all goes at the next start (tidy).
            let _ = fs::remove_dir_all(&folder);
            return Err(code);
        }
        Ok(id)
    }

    fn list_new(&self, found: &Found, id: &str, name: &str, size: u64, hash: &str) -> Result<(), Code> {
        self.db()?
            .execute(
                "INSERT INTO imports (id, name, kind, size, sha256, source_title, source_url, at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    id,
                    name,
                    found.kind,
                    size as i64,
                    hash,
                    one_line(&found.source.title, MAX_TITLE),
                    clean_url(&found.source.url),
                    now()
                ],
            )
            .map(|_| ())
            .map_err(|_| "internal")
    }

    /// The bytes all listed imports take.
    pub fn used(&self) -> Result<u64, Code> {
        self.db()?
            .query_row("SELECT COALESCE(SUM(size), 0) FROM imports", [], |r| r.get::<_, i64>(0))
            .map(|n| n.max(0) as u64)
            .map_err(|_| "internal")
    }

    /// Newest first.
    pub fn list(&self) -> Result<Vec<Import>, Code> {
        let conn = self.db()?;
        let read = || {
            let mut rows = conn.prepare(
                "SELECT id, name, kind, size, source_title, source_url, at FROM imports ORDER BY at DESC, rowid DESC",
            )?;
            let found = rows.query_map([], |r| {
                Ok(Import {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    kind: r.get(2)?,
                    size: r.get::<_, i64>(3)?.max(0) as u64,
                    source_title: r.get(4)?,
                    source_url: r.get(5)?,
                    at: r.get(6)?,
                })
            })?;
            found.collect::<rusqlite::Result<Vec<_>>>()
        };
        read().map_err(|_| "internal")
    }

    /// Where these imports are, in their order. The ids come from the page;
    /// the paths only from the list.
    pub fn paths(&self, ids: &[String]) -> Result<Vec<PathBuf>, Code> {
        let list = self.list()?;
        ids.iter()
            .map(|id| list.iter().find(|i| i.id == *id).map(|i| self.folder(&i.id).join(&i.name)).ok_or("cancelled"))
            .collect()
    }

    pub fn delete(&self, ids: &[String]) -> Result<(), Code> {
        let _guard = self.guard()?;
        for import in self.list()?.iter().filter(|i| ids.contains(&i.id)) {
            // First the file: without its row, nothing would show that it is there.
            match fs::remove_dir_all(self.folder(&import.id)) {
                Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(io_code(&e)),
                _ => {}
            }
            self.db()?.execute("DELETE FROM imports WHERE id = ?1", [&import.id]).map_err(|_| "internal")?;
        }
        Ok(())
    }

    /// At start: bring files and rows in step after a crash.
    pub fn tidy(&self) -> Result<(), Code> {
        let _guard = self.guard()?;
        // Until 0.5.1, files came from the browser extension in pieces.
        let _ = fs::remove_dir_all(self.dir.join("partial"));
        let list = self.list()?;
        for import in &list {
            // Only when it is certainly gone, not when it can't be reached.
            if let Ok(false) = self.folder(&import.id).join(&import.name).try_exists() {
                self.db()?.execute("DELETE FROM imports WHERE id = ?1", [&import.id]).map_err(|_| "internal")?;
            }
        }
        let known: HashSet<&str> = list.iter().map(|i| i.id.as_str()).collect();
        for folder in fs::read_dir(self.dir.join("files")).into_iter().flatten().flatten() {
            let name = folder.file_name();
            let name = name.to_string_lossy();
            // Only folders made here.
            if Uuid::parse_str(&name).is_ok() && !known.contains(name.as_ref()) {
                let _ = fs::remove_dir_all(folder.path());
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extract::tests::docx_with;

    struct Test {
        store: Store,
        dir: PathBuf,
    }

    impl Test {
        fn new() -> Self {
            Self::with_room(MAX_STORE)
        }

        fn with_room(max: u64) -> Self {
            let dir = std::env::temp_dir().join(format!("prep-imports-{}", Uuid::new_v4()));
            let conn = Connection::open_in_memory().unwrap();
            crate::db::migrate(&conn).unwrap();
            let store = Store { max, ..Store::new(dir.clone(), Arc::new(Mutex::new(conn))) };
            Self { store, dir }
        }

        fn save(&self, name: &str, kind: &str, data: &[u8]) -> Result<String, Code> {
            self.store.save(&found(name, kind), data)
        }

        /// Everything in the store's folder.
        fn files(&self) -> usize {
            fn count(dir: &Path) -> usize {
                let entries = fs::read_dir(dir).into_iter().flatten().flatten();
                entries.map(|e| if e.path().is_dir() { count(&e.path()) } else { 1 }).sum()
            }
            count(&self.dir)
        }
    }

    impl Drop for Test {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }

    fn found(name: &str, kind: &str) -> Found {
        let source = Source { title: "Bicycles".into(), url: "https://school.example/course?id=1&token=x".into() };
        Found { name: name.into(), kind: kind.into(), source }
    }

    #[test]
    fn a_file_is_listed_whole_and_kept_once() {
        let t = Test::new();
        let data = "Das Velo hat zwei Räder.\n".repeat(30_000).into_bytes();
        let id = t.save("Velo.md", "md", &data).unwrap();
        assert_eq!(t.save("Again.md", "md", &data), Ok(id.clone()), "the same file");
        let list = t.store.list().unwrap();
        assert_eq!((list.len(), list[0].id.as_str(), list[0].name.as_str()), (1, id.as_str(), "Velo.md"));
        assert_eq!((list[0].source_title.as_str(), list[0].source_url.as_str()), ("Bicycles", "https://school.example/course?id=1"));
        let path = t.store.paths(&[id.clone()]).unwrap().remove(0);
        assert_eq!(fs::read(&path).unwrap(), data);
        // A pack names its copy after this.
        assert_eq!(path.file_name().unwrap(), "Velo.md");
        assert_eq!((t.store.used().unwrap(), t.files()), (data.len() as u64, 1));
        t.store.delete(&[id.clone()]).unwrap();
        assert_eq!((t.store.used().unwrap(), t.files()), (0, 0));
        assert!(t.store.paths(&[id]).is_err());
    }

    #[test]
    fn content_has_to_match_its_type() {
        let t = Test::new();
        let docx = docx_with("<w:p><w:t>Velo</w:t></w:p>");
        for (kind, data) in [
            ("pdf", &b"\n%PDF-1.7 ..."[..]),
            ("png", b"\x89PNG\r\n\x1a\n..."),
            ("jpg", b"\xff\xd8\xff..."),
            ("docx", &docx),
            ("md", "# Räder".as_bytes()),
        ] {
            assert!(t.save("x", kind, data).is_ok(), "{kind}");
        }
        let listed = (t.files(), t.store.list().unwrap().len());
        let page = b"<!doctype html><title>Sign in</title>";
        for kind in ["pdf", "png", "jpeg", "docx", "pptx"] {
            assert_eq!(t.save("x", kind, page), Err("type_mismatch"), "{kind}");
        }
        assert_eq!(t.save("x", "pptx", &docx), Err("type_mismatch"));
        for text in [&b"a\0b"[..], b"\xff\xfe"] {
            assert_eq!(t.save("x", "txt", text), Err("type_mismatch"));
        }
        for kind in ["exe", "html", "", "PDF", "../x"] {
            assert_eq!(t.save("x", kind, page), Err("unsupported_type"), "{kind}");
        }
        assert_eq!((t.files(), t.store.list().unwrap().len()), listed, "nothing wrong is kept");
    }

    #[test]
    fn limits_hold() {
        let t = Test::with_room(10);
        assert_eq!(t.save("a.txt", "txt", b""), Err("bad_message"));
        assert_eq!(t.save(&"x".repeat(2000), "txt", b"hello"), Err("bad_message"));
        assert_eq!(t.save("a.txt", "txt", &vec![b'x'; MAX_READ as usize + 1]), Err("too_large"));
        assert_eq!(t.save("a.txt", "txt", b"hello world"), Err("store_full"));
        t.save("a.txt", "txt", b"hello").unwrap();
        assert_eq!(t.save("b.txt", "txt", b"world!"), Err("store_full"));
        t.save("b.txt", "txt", b"world").unwrap();
        assert_eq!(t.files(), 2);
        let with = |more: &str| {
            let json = format!(r#"{{"name":"a","kind":"txt","source":{{"title":"","url":""}}{more}}}"#);
            serde_json::from_str::<Found>(&json).is_ok()
        };
        assert!(with("") && !with(r#","path":"C:/x""#));
    }

    #[test]
    fn names_and_sources_are_made_safe() {
        for (name, kind, safe) in [
            ("Räder (2).pdf", "pdf", "Räder (2).pdf"),
            ("notes", "md", "notes.md"),
            ("page.html", "md", "page.html.md"),
            ("../../evil.txt", "txt", "evil.txt"),
            ("a\nb\u{0}.txt", "txt", "a b .txt"),
        ] {
            assert_eq!(file_name(name, kind), safe);
        }
        for name in ["", "..", "con", "nul.txt", "C:\\x", "x.txt:stream", &"x".repeat(500)] {
            let safe = file_name(name, "txt");
            assert!(crate::share::check_name(&safe).is_ok() && safe.ends_with(".txt"), "{name}: {safe}");
        }
        for (url, clean) in [
            ("https://me:pw@school.example/a?id=1&token=x#part", "https://school.example/a?id=1"),
            ("https://school.example/a;jsessionid=12?sesskey=x", "https://school.example/a"),
            ("https://school.example/?X-Amz-Signature=x&access_token=y&MoodleSession=z&PHPSESSID=1", "https://school.example/"),
            ("https://school.example/?q=r%C3%A4der&page=2", "https://school.example/?q=r%C3%A4der&page=2"),
            ("javascript:alert(1)", ""),
            ("file:///C:/x", ""),
            ("not a link", ""),
        ] {
            assert_eq!(clean_url(url), clean);
        }
        assert_eq!(clean_url(&format!("https://school.example/{}", "x".repeat(3000))), "");
        assert_eq!(one_line(" a\n\tb\u{7} ", 10), "a b");
    }

    #[test]
    fn a_start_after_a_crash_tidies_up() {
        let t = Test::new();
        let kept = t.save("kept.txt", "txt", b"kept").unwrap();
        let lost = t.save("lost.txt", "txt", b"lost").unwrap();
        fs::remove_file(&t.store.paths(&[lost]).unwrap()[0]).unwrap();
        // Written, but not listed; and a piece from the extension.
        let orphan = t.store.folder(&Uuid::new_v4().to_string());
        fs::create_dir_all(&orphan).unwrap();
        fs::write(orphan.join("x.txt"), "x").unwrap();
        fs::create_dir_all(t.dir.join("partial")).unwrap();
        fs::write(t.dir.join("partial/x.part"), "x").unwrap();
        // Not ours, so it stays.
        fs::create_dir_all(t.store.folder("other")).unwrap();

        t.store.tidy().unwrap();
        assert_eq!(t.store.list().unwrap().iter().map(|i| &i.id).collect::<Vec<_>>(), [&kept]);
        assert!(!orphan.exists() && t.store.folder("other").exists());
        assert_eq!(t.files(), 1);
    }
}
