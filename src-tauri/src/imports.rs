//! Web imports: the files the browser extension sent, until the user adds
//! them to a pack or deletes them (docs/EXTENSION.md).
//!
//! Nothing that comes in is trusted. A file is written to `partial/` first.
//! Once its size, hash and content are right, it is moved to
//! `files/<id>/<name>` and only then listed. Names on disk are made here.

use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::Url;
use uuid::Uuid;

use crate::extract::extract;
use crate::materials;
use crate::packs::{extension, MAX_READ};

/// What all imports may take together, with those still coming in.
pub const MAX_STORE: u64 = 2 * 1024 * 1024 * 1024;
/// Of one piece of a file, before base64.
pub const MAX_CHUNK: usize = 256 * 1024;
/// Transfers of one browser at once.
pub const MAX_OPEN: usize = 4;
/// Without a piece for this long, a transfer is no longer open. It can still go on.
pub const IDLE: Duration = Duration::from_secs(60);
/// Then what came of it is deleted.
const KEEP_PARTIAL: Duration = Duration::from_secs(24 * 60 * 60);
/// How long a transfer sent again is recognised.
const KEEP_TRANSFERS: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const MAX_TITLE: usize = 300;
const MAX_URL: usize = 2000;

/// What went wrong, as one of the protocol's codes.
pub type Code = &'static str;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub title: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Begin {
    pub transfer: Uuid,
    pub name: String,
    pub kind: String,
    pub size: u64,
    pub sha256: String,
    pub source: Source,
    /// The test of the setup guide: checked like any other, but never listed.
    #[serde(default)]
    pub test: bool,
}

#[derive(Debug, PartialEq)]
pub enum Begun {
    /// Go on from here.
    At(u64),
    /// It was finished before, as this import.
    Done(String),
}

#[derive(Debug, PartialEq)]
pub struct Committed {
    pub item: String,
    /// The same file was there already, and is kept once.
    pub duplicate: bool,
    /// The test of the setup guide.
    pub test: bool,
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

/// What is kept beside a partial file.
#[derive(Serialize, Deserialize)]
struct Partial {
    pairing: String,
    begin: Begin,
}

pub struct Store {
    dir: PathBuf,
    conn: Arc<Mutex<Connection>>,
    /// Held while files change, so limits hold with several browsers.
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

fn age(path: &Path) -> Duration {
    let changed = fs::metadata(path).and_then(|m| m.modified()).ok();
    changed.and_then(|t| t.elapsed().ok()).unwrap_or_default()
}

pub fn hex(bytes: &[u8]) -> String {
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
/// extension does this too, but isn't relied on.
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

fn hash_file(path: &Path) -> Result<String, Code> {
    let mut file = File::open(path).map_err(failed)?;
    let mut hash = Sha256::new();
    let mut buf = vec![0; 64 * 1024];
    loop {
        match file.read(&mut buf).map_err(failed)? {
            0 => return Ok(hex(&hash.finalize())),
            n => hash.update(&buf[..n]),
        }
    }
}

impl Store {
    pub fn new(dir: PathBuf, conn: Arc<Mutex<Connection>>) -> Self {
        Self { dir, conn, lock: Mutex::new(()), max: MAX_STORE }
    }

    #[cfg(test)]
    pub fn conn(&self) -> &Mutex<Connection> {
        &self.conn
    }

    fn db(&self) -> Result<MutexGuard<'_, Connection>, Code> {
        self.conn.lock().map_err(|_| "internal")
    }

    fn guard(&self) -> Result<MutexGuard<'_, ()>, Code> {
        self.lock.lock().map_err(|_| "internal")
    }

    fn partial(&self, transfer: &Uuid) -> (PathBuf, PathBuf) {
        let dir = self.dir.join("partial");
        (dir.join(format!("{transfer}.part")), dir.join(format!("{transfer}.json")))
    }

    fn folder(&self, id: &str) -> PathBuf {
        self.dir.join("files").join(id)
    }

    fn forget_partial(&self, transfer: &Uuid) {
        let (part, info) = self.partial(transfer);
        let _ = fs::remove_file(part);
        let _ = fs::remove_file(info);
    }

    /// The transfers that aren't finished. What can't be read is left to `tidy`.
    fn partials(&self) -> Vec<Partial> {
        let Ok(files) = fs::read_dir(self.dir.join("partial")) else { return Vec::new() };
        files
            .filter_map(|f| f.ok().map(|f| f.path()).filter(|p| extension(p) == "json"))
            .filter_map(|p| serde_json::from_slice(&fs::read(p).ok()?).ok())
            .collect()
    }

    /// One transfer, which has to belong to this browser.
    fn own(&self, pairing: &str, transfer: &Uuid) -> Result<(Partial, PathBuf), Code> {
        let (part, info) = self.partial(transfer);
        let found: Partial =
            fs::read(info).ok().and_then(|json| serde_json::from_slice(&json).ok()).ok_or("cancelled")?;
        if found.pairing == pairing { Ok((found, part)) } else { Err("cancelled") }
    }

    /// Start a transfer, or go on with one.
    pub fn begin(&self, pairing: &str, begin: Begin) -> Result<Begun, Code> {
        let _guard = self.guard()?;
        if !materials::TYPES.contains(&begin.kind.as_str()) {
            return Err("unsupported_type");
        }
        if begin.size > MAX_READ {
            return Err("too_large");
        }
        let is_hash = begin.sha256.len() == 64 && begin.sha256.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        if begin.size == 0 || !is_hash || begin.name.len() > 1000 || begin.source.title.len() > 4000 || begin.source.url.len() > 8000 {
            return Err("bad_message");
        }
        let done: Option<(String, String)> = self
            .db()?
            .query_row(
                "SELECT pairing_id, import_id FROM import_transfers WHERE id = ?1",
                [begin.transfer.to_string()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(|_| "internal")?;
        if let Some((owner, import)) = done {
            return if owner == pairing { Ok(Begun::Done(import)) } else { Err("bad_message") };
        }

        let (part, info) = self.partial(&begin.transfer);
        if info.exists() {
            let (known, _) = self.own(pairing, &begin.transfer).map_err(|_| "bad_message")?;
            // Another file under the same id is never mixed in.
            if known.begin != begin {
                return Err("bad_message");
            }
            let at = fs::metadata(&part).map_err(failed)?.len();
            return Ok(Begun::At(at));
        }

        self.tidy_partials();
        let others = self.partials();
        let open = |p: &&Partial| p.pairing == pairing && age(&self.partial(&p.begin.transfer).0) < IDLE;
        if others.iter().filter(open).count() >= MAX_OPEN {
            return Err("busy");
        }
        // With the whole size of each, so they also fit once all are there.
        let coming: u64 = others.iter().map(|p| p.begin.size).sum();
        if self.used()?.saturating_add(coming).saturating_add(begin.size) > self.max {
            return Err("store_full");
        }
        let transfer = begin.transfer;
        let written = (|| {
            fs::create_dir_all(self.dir.join("partial"))?;
            File::create_new(&part)?;
            let json = serde_json::to_vec(&Partial { pairing: pairing.into(), begin })?;
            fs::write(&info, json)
        })();
        written.map_err(|e| {
            self.forget_partial(&transfer);
            io_code(&e)
        })?;
        Ok(Begun::At(0))
    }

    /// Add a piece. Returns how much is there; one that came before changes nothing.
    pub fn chunk(&self, pairing: &str, transfer: &Uuid, offset: u64, data: &[u8]) -> Result<u64, Code> {
        let _guard = self.guard()?;
        if data.is_empty() || data.len() > MAX_CHUNK {
            return Err("bad_message");
        }
        let (known, part) = self.own(pairing, transfer)?;
        let at = fs::metadata(&part).map_err(failed)?.len();
        let end = offset.checked_add(data.len() as u64).ok_or("bad_message")?;
        if end > known.begin.size {
            return Err("too_large");
        }
        if end <= at {
            return Ok(at);
        }
        if offset != at {
            return Err("bad_offset");
        }
        let mut file = OpenOptions::new().append(true).open(&part).map_err(failed)?;
        if let Err(e) = file.write_all(data) {
            // Not half a piece: the next try starts where this one did.
            let _ = file.set_len(at);
            return Err(io_code(&e));
        }
        Ok(end)
    }

    /// Check what came and list it. A wrong file is deleted.
    pub fn commit(&self, pairing: &str, transfer: &Uuid) -> Result<Committed, Code> {
        let _guard = self.guard()?;
        // The answer to the first commit may have been lost.
        let done: Option<String> = self
            .db()?
            .query_row(
                "SELECT import_id FROM import_transfers WHERE id = ?1 AND pairing_id = ?2",
                [transfer.to_string().as_str(), pairing],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| "internal")?;
        if let Some(item) = done {
            return Ok(Committed { item, duplicate: false, test: false });
        }
        let (Partial { begin, .. }, part) = self.own(pairing, transfer)?;
        if fs::metadata(&part).map_err(failed)?.len() != begin.size {
            return Err("bad_offset");
        }
        let right = hash_file(&part)
            .and_then(|hash| if hash == begin.sha256 { Ok(()) } else { Err("bad_hash") })
            .and_then(|()| check_content(&part, &begin.kind));
        if let Err(code) = right {
            // A full disk or a locked file says nothing about this one.
            if matches!(code, "bad_hash" | "type_mismatch") {
                self.forget_partial(transfer);
            }
            return Err(code);
        }
        let id = Uuid::new_v4().to_string();
        if begin.test {
            self.remember(pairing, transfer, &id)?;
            self.forget_partial(transfer);
            return Ok(Committed { item: id, duplicate: false, test: true });
        }
        let same: Option<String> = self
            .db()?
            .query_row(
                "SELECT id FROM imports WHERE sha256 = ?1 AND kind = ?2",
                [&begin.sha256, &begin.kind],
                |r| r.get(0),
            )
            .optional()
            .map_err(|_| "internal")?;
        if let Some(item) = same {
            self.remember(pairing, transfer, &item)?;
            self.forget_partial(transfer);
            return Ok(Committed { item, duplicate: true, test: false });
        }

        let name = file_name(&begin.name, &begin.kind);
        let folder = self.folder(&id);
        let moved = (|| {
            OpenOptions::new().write(true).open(&part)?.sync_all()?;
            fs::create_dir_all(&folder)?;
            fs::rename(&part, folder.join(&name))
        })();
        let listed = moved.map_err(failed).and_then(|()| self.list_new(pairing, &begin, &id, &name));
        if let Err(code) = listed {
            // Back, so that the commit can be tried again.
            let _ = fs::rename(folder.join(&name), &part);
            let _ = fs::remove_dir(&folder);
            return Err(code);
        }
        self.forget_partial(transfer);
        Ok(Committed { item: id, duplicate: false, test: false })
    }

    fn list_new(&self, pairing: &str, begin: &Begin, id: &str, name: &str) -> Result<(), Code> {
        let conn = self.db()?;
        let add = || {
            let tx = conn.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO imports (id, name, kind, size, sha256, source_title, source_url, at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    id,
                    name,
                    begin.kind,
                    begin.size as i64,
                    begin.sha256,
                    one_line(&begin.source.title, MAX_TITLE),
                    clean_url(&begin.source.url),
                    now()
                ],
            )?;
            tx.execute(
                "INSERT INTO import_transfers (id, pairing_id, import_id, at) VALUES (?1, ?2, ?3, ?4)",
                params![begin.transfer.to_string(), pairing, id, now()],
            )?;
            tx.commit()
        };
        add().map_err(|_: rusqlite::Error| "internal")
    }

    fn remember(&self, pairing: &str, transfer: &Uuid, import: &str) -> Result<(), Code> {
        self.db()?
            .execute(
                "INSERT INTO import_transfers (id, pairing_id, import_id, at) VALUES (?1, ?2, ?3, ?4)",
                params![transfer.to_string(), pairing, import, now()],
            )
            .map(|_| ())
            .map_err(|_| "internal")
    }

    /// Stop a transfer. One that isn't there is stopped already.
    pub fn cancel(&self, pairing: &str, transfer: &Uuid) -> Result<(), Code> {
        let _guard = self.guard()?;
        if self.own(pairing, transfer).is_ok() {
            self.forget_partial(transfer);
        }
        Ok(())
    }

    /// Stop all transfers of a browser that was disconnected.
    pub fn cancel_all(&self, pairing: &str) -> Result<(), Code> {
        let _guard = self.guard()?;
        for p in self.partials().iter().filter(|p| p.pairing == pairing) {
            self.forget_partial(&p.begin.transfer);
        }
        Ok(())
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

    /// Delete what came of transfers that won't go on.
    fn tidy_partials(&self) {
        let Ok(files) = fs::read_dir(self.dir.join("partial")) else { return };
        for path in files.flatten().map(|f| f.path()) {
            // A pair goes by its data file, the one that changes.
            let (part, info) = (path.with_extension("part"), path.with_extension("json"));
            if !part.exists() || !info.exists() || age(&part) > KEEP_PARTIAL {
                let _ = fs::remove_file(path);
            }
        }
    }

    /// At start: bring files and rows in step after a crash.
    pub fn tidy(&self) -> Result<(), Code> {
        let _guard = self.guard()?;
        self.tidy_partials();
        let oldest = now() - KEEP_TRANSFERS.as_millis() as i64;
        self.db()?.execute("DELETE FROM import_transfers WHERE at < ?1", [oldest]).map_err(|_| "internal")?;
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
pub mod tests {
    use super::*;
    use crate::extract::tests::docx_with;

    pub struct Test {
        pub store: Arc<Store>,
        dir: PathBuf,
    }

    impl Test {
        pub fn new() -> Self {
            Self::with_room(MAX_STORE)
        }

        fn with_room(max: u64) -> Self {
            let dir = std::env::temp_dir().join(format!("prep-imports-{}", Uuid::new_v4()));
            let conn = Connection::open_in_memory().unwrap();
            crate::db::migrate(&conn).unwrap();
            let store = Store { max, ..Store::new(dir.clone(), Arc::new(Mutex::new(conn))) };
            Self { store: Arc::new(store), dir }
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

    pub fn begin(name: &str, kind: &str, data: &[u8]) -> Begin {
        Begin {
            transfer: Uuid::new_v4(),
            name: name.into(),
            kind: kind.into(),
            size: data.len() as u64,
            sha256: hex(&Sha256::digest(data)),
            source: Source { title: "Bicycles".into(), url: "https://school.example/course?id=1".into() },
            test: false,
        }
    }

    fn send(store: &Store, name: &str, kind: &str, data: &[u8]) -> Result<Committed, Code> {
        let begin = begin(name, kind, data);
        let transfer = begin.transfer;
        assert_eq!(store.begin("a", begin)?, Begun::At(0));
        for (n, piece) in data.chunks(MAX_CHUNK).enumerate() {
            store.chunk("a", &transfer, (n * MAX_CHUNK) as u64, piece)?;
        }
        store.commit("a", &transfer)
    }

    #[test]
    fn a_file_comes_in_pieces_and_is_listed_whole() {
        let t = Test::new();
        let data = "Das Velo hat zwei Räder.\n".repeat(30_000).into_bytes();
        assert!(data.len() > 2 * MAX_CHUNK);
        let done = send(&t.store, "Velo.md", "md", &data).unwrap();
        let list = t.store.list().unwrap();
        assert_eq!((list.len(), list[0].id.as_str(), list[0].name.as_str()), (1, done.item.as_str(), "Velo.md"));
        assert_eq!(list[0].source_url, "https://school.example/course?id=1");
        let path = t.store.paths(&[done.item.clone()]).unwrap().remove(0);
        assert_eq!(fs::read(&path).unwrap(), data);
        // A pack names its copy after this.
        assert_eq!(path.file_name().unwrap(), "Velo.md");
        assert_eq!((t.store.used().unwrap(), t.files()), (data.len() as u64, 1));
        t.store.delete(&[done.item.clone()]).unwrap();
        assert_eq!((t.store.used().unwrap(), t.files()), (0, 0));
        assert!(t.store.paths(&[done.item]).is_err());
    }

    #[test]
    fn it_goes_on_after_a_break_and_nothing_comes_twice() {
        let t = Test::new();
        let b = begin("a.txt", "txt", b"hello world");
        let id = b.transfer;
        assert_eq!(t.store.begin("a", b.clone()), Ok(Begun::At(0)));
        assert_eq!(t.store.chunk("a", &id, 0, b"hello"), Ok(5));
        assert_eq!(t.store.commit("a", &id), Err("bad_offset"), "it isn't whole");
        assert_eq!(t.store.begin("a", b.clone()), Ok(Begun::At(5)));
        assert_eq!(t.store.chunk("a", &id, 0, b"hello"), Ok(5), "sent again");
        assert_eq!(t.store.chunk("a", &id, 7, b"orld"), Err("bad_offset"));
        assert_eq!(t.store.chunk("a", &id, 5, b" world and more"), Err("too_large"));
        assert_eq!(t.store.begin("a", Begin { size: 12, ..b.clone() }), Err("bad_message"), "another file");
        assert_eq!(t.store.chunk("a", &id, 5, b" world"), Ok(11));
        let done = t.store.commit("a", &id).unwrap();
        assert_eq!(t.store.commit("a", &id).unwrap().item, done.item);
        assert_eq!(t.store.begin("a", b.clone()), Ok(Begun::Done(done.item.clone())));
        // The same file as a new transfer is kept once.
        let again = send(&t.store, "b.txt", "txt", b"hello world").unwrap();
        assert_eq!(again, Committed { item: done.item.clone(), duplicate: true, test: false });
        assert_eq!(t.files(), 1);
        // Deleted, it doesn't come back by itself.
        t.store.delete(&[done.item.clone()]).unwrap();
        assert_eq!(t.store.begin("a", b), Ok(Begun::Done(done.item)));
        assert!(t.store.list().unwrap().is_empty());
    }

    #[test]
    fn a_browser_reaches_only_its_own_transfers() {
        let t = Test::new();
        let b = begin("a.txt", "txt", b"hello");
        let id = b.transfer;
        t.store.begin("a", b.clone()).unwrap();
        assert_eq!(t.store.begin("b", b.clone()), Err("bad_message"));
        assert_eq!(t.store.chunk("b", &id, 0, b"hello"), Err("cancelled"));
        assert_eq!(t.store.commit("b", &id), Err("cancelled"));
        t.store.cancel("b", &id).unwrap();
        t.store.cancel_all("b").unwrap();
        assert_eq!(t.store.chunk("a", &id, 0, b"hello"), Ok(5));
        t.store.commit("a", &id).unwrap();
        assert_eq!(t.store.begin("b", b), Err("bad_message"));

        let b = begin("b.txt", "txt", b"other");
        t.store.begin("a", b.clone()).unwrap();
        t.store.cancel("a", &b.transfer).unwrap();
        t.store.cancel("a", &b.transfer).unwrap();
        assert_eq!(t.store.chunk("a", &b.transfer, 0, b"other"), Err("cancelled"));
        assert_eq!(t.files(), 1);
    }

    #[test]
    fn content_has_to_match_its_hash_and_type() {
        let t = Test::new();
        let docx = docx_with("<w:p><w:t>Velo</w:t></w:p>");
        for (kind, data) in [
            ("pdf", &b"\n%PDF-1.7 ..."[..]),
            ("png", b"\x89PNG\r\n\x1a\n..."),
            ("jpg", b"\xff\xd8\xff..."),
            ("docx", &docx),
            ("md", "# Räder".as_bytes()),
        ] {
            assert!(send(&t.store, "x", kind, data).is_ok(), "{kind}");
        }
        let listed = t.files();
        let page = b"<!doctype html><title>Sign in</title>";
        for kind in ["pdf", "png", "jpeg", "docx", "pptx"] {
            assert_eq!(send(&t.store, "x", kind, page), Err("type_mismatch"), "{kind}");
        }
        assert_eq!(send(&t.store, "x", "pptx", &docx), Err("type_mismatch"));
        for text in [&b"a\0b"[..], b"\xff\xfe"] {
            assert_eq!(send(&t.store, "x", "txt", text), Err("type_mismatch"));
        }
        for kind in ["exe", "html", "", "PDF", "../x"] {
            assert_eq!(send(&t.store, "x", kind, page), Err("unsupported_type"), "{kind}");
        }
        let wrong = begin("a.txt", "txt", b"hello");
        t.store.begin("a", wrong.clone()).unwrap();
        t.store.chunk("a", &wrong.transfer, 0, b"hellO").unwrap();
        assert_eq!(t.store.commit("a", &wrong.transfer), Err("bad_hash"));
        assert_eq!(t.files(), listed, "nothing wrong is kept");
    }

    #[test]
    fn limits_hold() {
        let t = Test::with_room(1000);
        let b = begin("a.txt", "txt", b"hello");
        for (wrong, code) in [
            (Begin { size: MAX_READ + 1, ..b.clone() }, "too_large"),
            (Begin { size: 0, ..b.clone() }, "bad_message"),
            (Begin { sha256: "x".repeat(64), ..b.clone() }, "bad_message"),
            (Begin { sha256: String::new(), ..b.clone() }, "bad_message"),
            (Begin { name: "x".repeat(2000), ..b.clone() }, "bad_message"),
            (Begin { size: 1001, ..b.clone() }, "store_full"),
        ] {
            assert_eq!(t.store.begin("a", wrong), Err(code));
        }
        // What is still coming counts whole.
        t.store.begin("a", Begin { size: 600, ..b.clone() }).unwrap();
        let more = || Begin { transfer: Uuid::new_v4(), ..b.clone() };
        assert_eq!(t.store.begin("a", Begin { size: 401, ..more() }), Err("store_full"));
        for _ in 1..MAX_OPEN {
            t.store.begin("a", more()).unwrap();
        }
        assert_eq!(t.store.begin("a", more()), Err("busy"));
        assert!(t.store.begin("b", more()).is_ok(), "another browser");
        assert_eq!(t.store.chunk("a", &b.transfer, 0, &vec![0; MAX_CHUNK + 1]), Err("bad_message"));
        assert_eq!(t.store.chunk("a", &b.transfer, 0, b""), Err("bad_message"));
        assert_eq!(t.store.chunk("a", &b.transfer, u64::MAX, b"x"), Err("bad_message"));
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
    fn the_test_of_the_guide_is_never_listed() {
        let t = Test::new();
        let b = Begin { test: true, ..begin("test.txt", "txt", b"hello") };
        t.store.begin("a", b.clone()).unwrap();
        t.store.chunk("a", &b.transfer, 0, b"hello").unwrap();
        t.store.commit("a", &b.transfer).unwrap();
        assert!(t.store.list().unwrap().is_empty() && t.files() == 0);
    }

    #[test]
    fn a_start_after_a_crash_tidies_up() {
        let t = Test::new();
        let kept = send(&t.store, "kept.txt", "txt", b"kept").unwrap().item;
        let lost = send(&t.store, "lost.txt", "txt", b"lost").unwrap().item;
        let open = begin("open.txt", "txt", b"open");
        t.store.begin("a", open.clone()).unwrap();
        fs::remove_file(&t.store.paths(&[lost]).unwrap()[0]).unwrap();
        // Moved, but not listed yet; and a piece without its description.
        let orphan = t.store.folder(&Uuid::new_v4().to_string());
        fs::create_dir_all(&orphan).unwrap();
        fs::write(orphan.join("x.txt"), "x").unwrap();
        fs::write(t.store.partial(&Uuid::new_v4()).0, "x").unwrap();
        // Not ours, so it stays.
        fs::create_dir_all(t.store.folder("other")).unwrap();

        t.store.tidy().unwrap();
        assert_eq!(t.store.list().unwrap().iter().map(|i| &i.id).collect::<Vec<_>>(), [&kept]);
        assert!(!orphan.exists() && t.store.folder("other").exists());
        assert_eq!(t.store.begin("a", open), Ok(Begun::At(0)), "it can still go on");
        assert_eq!(t.files(), 3);
    }
}
