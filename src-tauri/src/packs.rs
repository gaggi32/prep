//! Packs on disk: one folder each in the packs folder (docs/SPEC.md, Data).
//!
//! A pack's folder is the truth. `pack.json` says which pack it is, and
//! [`rescan`] brings the database's list in step with the folders it finds:
//! renamed, copied, added and missing ones. A folder without a `pack.json` is
//! not a pack, so a new pack gets its `pack.json` last: one that was never
//! finished is never listed.
//!
//! Nothing here asks the UI for a path. It names a pack by its id, whose
//! folder name only this file writes to the database, and a file in it by its
//! place in the pack, which [`find_file`] checks.
//!
//! Functions that change folders or rows expect the caller to hold the one
//! lock for that (`AppState::packs_lock`), so two never mix.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::UNIX_EPOCH;

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use uuid::Uuid;

use crate::extract::extract;
use crate::settings::{valid_pack_id, AUTO_LANGUAGE};

/// The packs folder inside Documents. A dev build has its own, so it never
/// touches real packs.
pub const DEFAULT_DIR: &str = if cfg!(debug_assertions) { "Prep (dev)" } else { "Prep" };

pub const PACK_FILE: &str = "pack.json";
pub const REQUEST_FILE: &str = "request.json";
const FOLDERS: &[&str] = &["sources", "work", "out", "export"];

/// A pack.json or request.json is a few KB.
pub const MAX_JSON: u64 = 1024 * 1024;
/// The largest file shown in the app.
pub const MAX_READ: u64 = 100 * 1024 * 1024;
/// A listing stops here, so a pack folder full of other things can't hang it.
pub const MAX_FILES: usize = 2000;
pub const MAX_DEPTH: usize = 8;

/// What "Open" may start in its usual program. Anything that could run code
/// (programs, scripts, shortcuts, web pages) only shows in its folder.
const OPENABLE: &[&str] = &["pdf", "png", "jpg", "jpeg", "txt", "md", "json", "docx", "pptx"];

/// No run yet.
pub const NEW: &str = "new";
/// Made, and the check found nothing wrong.
pub const READY: &str = "ready";
/// Made, but the check still finds errors after the last repair.
pub const REVIEW: &str = "review";
/// What a pack.json may say. Anything else counts as [`NEW`].
const STATUSES: &[&str] = &[NEW, READY, REVIEW];
/// Only in the database: the folder isn't there. It comes back with it.
pub const MISSING: &str = "missing";

// ---- request.json --------------------------------------------------------------
//
// `requestSchema` in src/lib/pack/schema.ts, field for field and limit for
// limit; rustSync.test.ts compares the lists.

pub const DEPTHS: &[&str] = &["compact", "normal", "thorough"];
pub const AMOUNTS: &[&str] = &["fewer", "normal", "more"];
pub const SOURCE_ROLES: &[&str] = &["objectives", "solutions", "handout", "notes", "other", "context"];
/// Background for Claude, not what the pack is made from. Requests with such a
/// file are version 2; others stay 1, for older versions of Prep.
const CONTEXT: &str = "context";
pub const MAX_SOURCES: usize = 40;
const MAX_TITLE: usize = 200;
const MAX_SUBJECT: usize = 100;
/// Also for a change to a pack.
pub const MAX_WISHES: usize = 4000;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LanguageRef {
    pub code: String,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Outputs {
    pub guide: bool,
    pub exercises: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub file: String,
    pub role: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub format: String,
    pub version: u32,
    pub title: String,
    pub subject: String,
    pub language: LanguageRef,
    pub terms_language: Option<LanguageRef>,
    pub depth: String,
    pub exercise_amount: String,
    pub outputs: Outputs,
    pub wishes: String,
    pub exam_date: Option<String>,
    pub sources: Vec<Source>,
}

/// What New pack sends: a [`Request`] whose files are still where the user
/// picked them, named by the ids `materials.rs` gave them.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NewPack {
    pub title: String,
    pub subject: String,
    pub language: LanguageRef,
    pub terms_language: Option<LanguageRef>,
    pub depth: String,
    pub exercise_amount: String,
    pub outputs: Outputs,
    pub wishes: String,
    pub exam_date: Option<String>,
    pub sources: Vec<NewSource>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NewSource {
    pub id: u64,
    pub role: String,
}

impl NewPack {
    /// Without its files, which [`create`] adds.
    pub fn request(self) -> Request {
        Request {
            format: "prep-request".into(),
            version: 1,
            title: self.title,
            subject: self.subject,
            language: self.language,
            terms_language: self.terms_language,
            depth: self.depth,
            exercise_amount: self.exercise_amount,
            outputs: self.outputs,
            wishes: self.wishes,
            exam_date: self.exam_date,
            sources: Vec::new(),
        }
    }
}

/// Length as JavaScript and zod count it.
pub fn js_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// Trimmed as JavaScript trims (which takes a byte order mark for a space).
pub fn js_trim(s: &str) -> &str {
    s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// On one line: a line break or other control character becomes a space.
fn one_line(s: &str) -> String {
    let flat: String = s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    js_trim(&flat).to_owned()
}

/// "de", "de-CH" or "auto": LANGUAGE_CODE in schema.ts.
fn valid_language(code: &str) -> bool {
    let (base, region) = match code.split_once('-') {
        Some((base, region)) => (base, Some(region)),
        None => (code, None),
    };
    code == AUTO_LANGUAGE
        || ((2..=3).contains(&base.len())
            && base.bytes().all(|b| b.is_ascii_lowercase())
            && region.map_or(true, |r| r.len() == 2 && r.bytes().all(|b| b.is_ascii_uppercase())))
}

/// YYYY-MM-DD.
fn valid_date(date: &str) -> bool {
    date.len() == 10
        && date.bytes().enumerate().all(|(i, b)| if i == 4 || i == 7 { b == b'-' } else { b.is_ascii_digit() })
}

impl LanguageRef {
    fn checked(self) -> Result<Self, String> {
        let name = one_line(&self.name);
        if !valid_language(&self.code) || name.is_empty() || js_len(&name) > 60 {
            return Err("Prep doesn't know that language.".into());
        }
        Ok(Self { name, ..self })
    }
}

impl Request {
    /// Cleaned up, or what is wrong with it. Everything but the files.
    fn checked_job(mut self) -> Result<Self, String> {
        if self.format != "prep-request" || !matches!(self.version, 1 | 2) {
            return Err("This is not a request Prep can read.".into());
        }
        self.title = one_line(&self.title);
        if self.title.is_empty() {
            return Err("Give the pack a title.".into());
        }
        if js_len(&self.title) > MAX_TITLE {
            return Err(format!("The title is too long ({MAX_TITLE} characters at most)."));
        }
        self.subject = one_line(&self.subject);
        if js_len(&self.subject) > MAX_SUBJECT {
            return Err(format!("The subject is too long ({MAX_SUBJECT} characters at most)."));
        }
        self.language = self.language.checked()?;
        self.terms_language = self.terms_language.map(LanguageRef::checked).transpose()?;
        if !DEPTHS.contains(&self.depth.as_str()) || !AMOUNTS.contains(&self.exercise_amount.as_str()) {
            return Err("Prep doesn't know that depth or number of exercises.".into());
        }
        if !self.outputs.guide && !self.outputs.exercises {
            return Err("Choose the study guide, the exercises or both.".into());
        }
        self.wishes = js_trim(&self.wishes).to_owned();
        if js_len(&self.wishes) > MAX_WISHES {
            return Err(format!("The wishes are too long ({MAX_WISHES} characters at most)."));
        }
        if self.exam_date.as_deref().is_some_and(|d| !valid_date(d)) {
            return Err("The exam date is not a date.".into());
        }
        Ok(self)
    }

    /// Its files: some, in `sources/`, and really in the pack at `dir`.
    fn check_sources(&self, dir: &Path) -> Result<(), String> {
        check_source_count(self.sources.len())?;
        check_not_only_context(self.sources.iter().map(|s| s.role.as_str()))?;
        for s in &self.sources {
            if !SOURCE_ROLES.contains(&s.role.as_str()) {
                return Err("Prep doesn't know that kind of file.".into());
            }
            if !s.file.starts_with("sources/") || js_len(&s.file) > 300 || !find_file(dir, &s.file)?.real.is_file() {
                return Err(format!("{} is not one of the pack's files.", s.file));
            }
        }
        Ok(())
    }
}

fn check_source_count(n: usize) -> Result<(), String> {
    match n {
        0 => Err("Add at least one file.".into()),
        n if n > MAX_SOURCES => Err(format!("A pack takes {MAX_SOURCES} files at most.")),
        _ => Ok(()),
    }
}

fn check_not_only_context<'a>(mut roles: impl Iterator<Item = &'a str>) -> Result<(), String> {
    if roles.all(|role| role == CONTEXT) {
        return Err("Add at least one file that isn't only context.".into());
    }
    Ok(())
}

// ---- pack.json -----------------------------------------------------------------

/// `pack.json`: the app's own record of a pack. Claude never writes it, but
/// its folder can come from anywhere, so [`PackFile::checked`] guards what
/// goes on into the database.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackFile {
    pub format: String,
    pub version: u32,
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub subject: String,
    pub language: String,
    #[serde(default)]
    pub terms_language: Option<String>,
    #[serde(default)]
    pub exam_date: Option<String>,
    pub created: String,
    pub updated: String,
    pub status: String,
    /// The Claude session repair and revise runs go on with.
    #[serde(default)]
    pub session_id: Option<String>,
    /// What the last check found (docs/RUNNER.md §4); null before the first.
    #[serde(default)]
    pub checks: Json,
}

impl PackFile {
    fn new(id: String, req: &Request, status: &str, now: String) -> Self {
        let mut pack = Self {
            format: "prep-pack".into(),
            version: 1,
            id,
            title: String::new(),
            subject: String::new(),
            language: String::new(),
            terms_language: None,
            exam_date: None,
            created: now.clone(),
            updated: String::new(),
            status: status.into(),
            session_id: None,
            checks: Json::Null,
        };
        pack.take(req, now);
        pack
    }

    /// What it repeats from request.json.
    fn take(&mut self, req: &Request, now: String) {
        self.title = req.title.clone();
        self.subject = req.subject.clone();
        self.language = req.language.code.clone();
        self.terms_language = req.terms_language.as_ref().map(|l| l.code.clone());
        self.exam_date = req.exam_date.clone();
        self.updated = now;
    }

    /// Cleaned up, or None when it is not a pack this version can read. The
    /// session id ends up on a command line, so it has to be a plain UUID.
    pub fn checked(mut self) -> Option<Self> {
        self.title = one_line(&self.title);
        self.subject = one_line(&self.subject);
        let fine = self.format == "prep-pack"
            && self.version == 1
            && valid_pack_id(&self.id)
            && !self.title.is_empty()
            && js_len(&self.title) <= MAX_TITLE
            && js_len(&self.subject) <= MAX_SUBJECT
            && valid_language(&self.language)
            && self.created.len() <= 40
            && self.updated.len() <= 40;
        if !fine {
            return None;
        }
        self.terms_language = self.terms_language.filter(|l| valid_language(l));
        self.exam_date = self.exam_date.filter(|d| valid_date(d));
        self.session_id = self.session_id.filter(|s| s.len() == 36 && Uuid::try_parse(s).is_ok());
        if !STATUSES.contains(&self.status.as_str()) {
            self.status = NEW.into();
        }
        Some(self)
    }
}

/// A small JSON file in `dir`, which may be in a pack.
pub fn read_json<T: serde::de::DeserializeOwned>(dir: &Path, name: &str) -> Result<T, String> {
    let bad = || format!("This pack's {name} can't be read.");
    let path = dir.join(name);
    if !fs::symlink_metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= MAX_JSON) {
        return Err(bad());
    }
    let raw = fs::read_to_string(path).map_err(|_| bad())?;
    serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| bad())
}

/// Write-then-rename, so a crash mid-write never leaves half a file.
pub fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let mut json = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    json.push('\n');
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, json)
        .and_then(|()| fs::rename(&tmp, path))
        .map_err(|e| format!("Could not write {}: {e}", path.display()))
}

pub enum Found {
    /// No pack.json: not a pack.
    Nothing,
    /// There is one, but it can't be read (damaged, from a newer Prep, not
    /// downloaded by OneDrive yet).
    Unreadable,
    Pack(PackFile),
}

pub fn read_pack(dir: &Path) -> Found {
    let path = dir.join(PACK_FILE);
    let size = match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => meta.len(),
        Ok(_) => return Found::Nothing,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Found::Nothing,
        Err(_) => return Found::Unreadable,
    };
    if size > MAX_JSON {
        return Found::Unreadable;
    }
    fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<PackFile>(raw.trim_start_matches('\u{feff}')).ok())
        .and_then(PackFile::checked)
        .map_or(Found::Unreadable, Found::Pack)
}

pub fn read_pack_file(dir: &Path) -> Result<PackFile, String> {
    match read_pack(dir) {
        Found::Pack(pack) => Ok(pack),
        _ => Err("This pack's pack.json can't be read.".into()),
    }
}

// ---- the database's list ---------------------------------------------------------

pub(crate) fn locked(conn: &Mutex<Connection>) -> Result<MutexGuard<'_, Connection>, String> {
    conn.lock().map_err(|_| "Database lock poisoned".into())
}

pub(crate) fn sql<T>(result: rusqlite::Result<T>) -> Result<T, String> {
    result.map_err(|e| e.to_string())
}

/// Now, as every time in the database: 2026-11-28T20:15:00Z.
pub(crate) fn now(conn: &Mutex<Connection>) -> Result<String, String> {
    sql(locked(conn)?.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%SZ', 'now')", [], |r| r.get(0)))
}

/// Add or update a pack's row. Its slug stays what it was first.
fn put_row(conn: &Connection, pack: &PackFile, dir_name: &str) -> Result<(), String> {
    sql(conn.execute(
        "INSERT INTO packs (id, slug, dir_name, title, subject, language, terms_language, exam_date,
                            status, session_id, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
         ON CONFLICT (id) DO UPDATE SET
           dir_name = excluded.dir_name, title = excluded.title, subject = excluded.subject,
           language = excluded.language, terms_language = excluded.terms_language,
           exam_date = excluded.exam_date, status = excluded.status, session_id = excluded.session_id,
           created_at = excluded.created_at, updated_at = excluded.updated_at",
        params![
            pack.id, slug(&pack.title), dir_name, pack.title, pack.subject, pack.language,
            pack.terms_language, pack.exam_date, pack.status, pack.session_id, pack.created, pack.updated,
        ],
    ))?;
    Ok(())
}

/// What a row says that comes from the folder, to see whether it changed.
#[derive(PartialEq)]
struct Row {
    dir_name: String,
    title: String,
    subject: String,
    language: String,
    terms_language: Option<String>,
    exam_date: Option<String>,
    status: String,
    session_id: Option<String>,
    created: String,
    updated: String,
}

impl Row {
    fn of(pack: &PackFile, dir_name: &str) -> Self {
        Self {
            dir_name: dir_name.into(),
            title: pack.title.clone(),
            subject: pack.subject.clone(),
            language: pack.language.clone(),
            terms_language: pack.terms_language.clone(),
            exam_date: pack.exam_date.clone(),
            status: pack.status.clone(),
            session_id: pack.session_id.clone(),
            created: pack.created.clone(),
            updated: pack.updated.clone(),
        }
    }
}

fn rows(conn: &Mutex<Connection>) -> Result<HashMap<String, Row>, String> {
    let conn = locked(conn)?;
    let mut stmt = sql(conn.prepare(
        "SELECT id, dir_name, title, subject, language, terms_language, exam_date, status, session_id,
                created_at, updated_at FROM packs",
    ))?;
    let found = sql(stmt.query_map([], |r| {
        Ok((
            r.get(0)?,
            Row {
                dir_name: r.get(1)?,
                title: r.get(2)?,
                subject: r.get(3)?,
                language: r.get(4)?,
                terms_language: r.get(5)?,
                exam_date: r.get(6)?,
                status: r.get(7)?,
                session_id: r.get(8)?,
                created: r.get(9)?,
                updated: r.get(10)?,
            },
        ))
    }))?;
    sql(found.collect())
}

/// Folder names in the packs folder that can be a pack: real folders (not
/// links to one elsewhere), not hidden, sorted.
fn folders(root: &Path) -> Result<Vec<String>, String> {
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        // Not made yet, or its drive isn't connected.
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("Could not read {}: {e}", root.display())),
    };
    let mut names = Vec::new();
    for entry in entries {
        // Stopping here beats calling the packs after it missing.
        let entry = entry.map_err(|e| format!("Could not read {}: {e}", root.display()))?;
        if entry.file_type().is_ok_and(|t| t.is_dir()) {
            names.extend(entry.file_name().into_string().ok().filter(|n| is_folder_name(n)));
        }
    }
    names.sort();
    Ok(names)
}

/// Bring the list in step with the folders in `root`. Returns whether
/// anything in it changed.
pub fn rescan(conn: &Mutex<Connection>, root: &Path) -> Result<bool, String> {
    let known = rows(conn)?;
    let mut here: HashMap<String, (String, PackFile)> = HashMap::new();
    let mut copies: Vec<(String, PackFile)> = Vec::new();
    let mut unreadable: HashSet<String> = HashSet::new();
    for name in folders(root)? {
        match read_pack(&root.join(&name)) {
            Found::Nothing => {}
            Found::Unreadable => {
                unreadable.insert(name);
            }
            Found::Pack(pack) => {
                let is_known_place = known.get(&pack.id).is_some_and(|row| row.dir_name == name);
                match here.remove(&pack.id) {
                    None => {
                        here.insert(pack.id.clone(), (name, pack));
                    }
                    // Two folders with one id: someone copied a pack. The one
                    // already listed (or the first by name) is the original.
                    Some(other) if is_known_place => {
                        copies.push(other);
                        here.insert(pack.id.clone(), (name, pack));
                    }
                    Some(other) => {
                        copies.push((name, pack));
                        here.insert(other.1.id.clone(), other);
                    }
                }
            }
        }
    }
    for (name, mut pack) in copies {
        pack.id = Uuid::new_v4().to_string();
        // The session belongs to the original.
        pack.session_id = None;
        match write_json(&root.join(&name).join(PACK_FILE), &pack) {
            Ok(()) => {
                here.insert(pack.id.clone(), (name, pack));
            }
            // Not listed until its pack.json can say it is another pack.
            Err(e) => eprintln!("{e}"),
        }
    }

    let taken: HashSet<&str> = here.values().map(|(name, _)| name.as_str()).collect();
    let mut guard = locked(conn)?;
    let tx = sql(guard.transaction())?;
    let mut changed = false;
    // Folders can swap names, or a new one take a missing one's. Every row
    // that has to give its name up does so first: no folder has ':' + id.
    for (id, row) in &known {
        let gives_up = match here.get(id) {
            Some((name, _)) => *name != row.dir_name,
            None => taken.contains(row.dir_name.as_str()),
        };
        if gives_up {
            sql(tx.execute("UPDATE packs SET dir_name = ':' || id WHERE id = ?1", [id]))?;
            changed = true;
        }
    }
    for (id, row) in &known {
        if !here.contains_key(id) && !unreadable.contains(&row.dir_name) && row.status != MISSING {
            sql(tx.execute("UPDATE packs SET status = ?2 WHERE id = ?1", [id.as_str(), MISSING]))?;
            changed = true;
        }
    }
    for (id, (name, pack)) in &here {
        if known.get(id) != Some(&Row::of(pack, name)) {
            put_row(&tx, pack, name)?;
            changed = true;
        }
    }
    sql(tx.commit())?;
    Ok(changed)
}

// ---- finding a pack and its files -------------------------------------------------

const GONE: &str = "This pack's folder is missing.";

/// One plain folder name: no separator, no drive, no "..", not hidden.
fn is_folder_name(name: &str) -> bool {
    let mut parts = Path::new(name).components();
    !name.starts_with('.')
        && !name.contains(['/', '\\', ':'])
        && matches!((parts.next(), parts.next()), (Some(Component::Normal(p)), None) if p == name)
}

/// The pack's folder, or None when it is missing.
fn find_dir(conn: &Mutex<Connection>, root: &Path, id: &str) -> Result<Option<PathBuf>, String> {
    let name: Option<String> =
        sql(locked(conn)?.query_row("SELECT dir_name FROM packs WHERE id = ?1", [id], |r| r.get(0)).optional())?;
    let name = name.ok_or("There is no such pack.")?;
    let dir = root.join(&name);
    // Not a link to a folder somewhere else.
    let real = is_folder_name(&name) && fs::symlink_metadata(&dir).is_ok_and(|m| m.file_type().is_dir());
    Ok(real.then_some(dir))
}

pub fn pack_dir(conn: &Mutex<Connection>, root: &Path, id: &str) -> Result<PathBuf, String> {
    find_dir(conn, root, id)?.ok_or_else(|| GONE.into())
}

/// A file or folder in a pack.
#[derive(Debug)]
pub struct InPack {
    /// As the user knows it, for other programs.
    pub path: PathBuf,
    /// Where it really is, links followed: checked to be in the pack.
    pub real: PathBuf,
}

/// `rel` (like "sources/Notes.pdf") in the pack at `dir`. Refuses anything
/// that is not below it, also through a link.
pub fn find_file(dir: &Path, rel: &str) -> Result<InPack, String> {
    let odd = rel.len() > 1000
        || rel.contains(['\\', ':', '\0'])
        || rel.split('/').any(|part| part.is_empty() || part == "." || part == "..");
    if odd {
        return Err("That is not a file in this pack.".into());
    }
    let path = rel.split('/').fold(dir.to_path_buf(), |path, part| path.join(part));
    let real = path.canonicalize().map_err(|_| format!("{rel} isn't there any more."))?;
    let top = dir.canonicalize().map_err(|_| GONE)?;
    if real == top || !real.starts_with(&top) {
        return Err("That is not a file in this pack.".into());
    }
    Ok(InPack { path, real })
}

#[derive(Debug, PartialEq, Serialize)]
pub struct PackEntry {
    /// Its place in the pack, always with "/".
    pub path: String,
    pub size: u64,
    /// Milliseconds since 1970.
    pub modified: u64,
}

/// Every file in the pack, sorted. Links and hidden things (`work/.history`)
/// are left out.
pub fn list_files(dir: &Path) -> Result<Vec<PackEntry>, String> {
    let mut found = Vec::new();
    let mut todo = vec![(dir.to_path_buf(), String::new(), 0)];
    while let Some((folder, prefix, depth)) = todo.pop() {
        let entries = match fs::read_dir(&folder) {
            Ok(entries) => entries,
            Err(_) if depth == 0 => return Err(GONE.into()),
            // It went away, or may not be read: show the rest.
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let Ok(name) = entry.file_name().into_string() else { continue };
            let (Ok(kind), false) = (entry.file_type(), name.starts_with('.')) else { continue };
            let path = format!("{prefix}{name}");
            if kind.is_dir() && depth + 1 < MAX_DEPTH {
                todo.push((entry.path(), format!("{path}/"), depth + 1));
            } else if kind.is_file() {
                let Ok(meta) = entry.metadata() else { continue };
                let modified = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok());
                found.push(PackEntry { path, size: meta.len(), modified: modified.map_or(0, |d| d.as_millis() as u64) });
                if found.len() >= MAX_FILES {
                    todo.clear();
                    break;
                }
            }
        }
    }
    found.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(found)
}

pub fn read_file(dir: &Path, rel: &str) -> Result<Vec<u8>, String> {
    let file = find_file(dir, rel)?;
    let meta = fs::metadata(&file.real).map_err(|e| e.to_string())?;
    if !meta.is_file() {
        return Err(format!("{rel} is not a file."));
    }
    if meta.len() > MAX_READ {
        return Err(format!("{rel} is too large to show here."));
    }
    fs::read(&file.real).map_err(|e| format!("Could not read {rel}: {e}"))
}

/// The extension in lower case, "" when there is none.
pub fn extension(path: &Path) -> String {
    path.extension().and_then(|e| e.to_str()).unwrap_or_default().to_ascii_lowercase()
}

/// A file "Open" may start: a document, by the name it is opened with and by
/// the one it really has.
pub fn find_openable(dir: &Path, rel: &str) -> Result<PathBuf, String> {
    let file = find_file(dir, rel)?;
    let document = |path: &Path| OPENABLE.contains(&extension(path).as_str());
    if !file.real.is_file() || !document(&file.path) || !document(&file.real) {
        return Err("Prep only opens documents and pictures. Use \"Show in folder\" for this one.".into());
    }
    Ok(file.path)
}

// ---- making a pack -------------------------------------------------------------

/// A title as a folder name: lower-case ASCII letters, digits and dashes, so
/// it is the same on every computer and safe on a command line.
pub fn slug(title: &str) -> String {
    let mut out = String::new();
    for c in title.chars().flat_map(char::to_lowercase) {
        let plain = match c {
            'a'..='z' | '0'..='9' => {
                out.push(c);
                continue;
            }
            'ä' | 'æ' => "ae",
            'ö' | 'œ' => "oe",
            'ü' => "ue",
            'ß' => "ss",
            'à' | 'á' | 'â' | 'ã' | 'å' => "a",
            'ç' => "c",
            'è' | 'é' | 'ê' | 'ë' => "e",
            'ì' | 'í' | 'î' | 'ï' => "i",
            'ñ' => "n",
            'ò' | 'ó' | 'ô' | 'õ' | 'ø' => "o",
            'ù' | 'ú' | 'û' => "u",
            'ý' | 'ÿ' => "y",
            // Accents on their own (how macOS splits letters) and apostrophes.
            '\u{300}'..='\u{36f}' | '\'' | '’' => "",
            _ if out.is_empty() || out.ends_with('-') => "",
            _ => "-",
        };
        out.push_str(plain);
    }
    out.truncate(60);
    let out = out.trim_matches('-');
    // Windows keeps these names for devices.
    let device = matches!(out, "con" | "prn" | "aux" | "nul")
        || (out.len() == 4 && (out.starts_with("com") || out.starts_with("lpt")) && out.ends_with(|c: char| c.is_ascii_digit()));
    match out {
        "" => "pack".into(),
        _ if device => format!("pack-{out}"),
        _ => out.into(),
    }
}

/// Make a new folder for a pack called `slug`, or `slug-2` and so on. A
/// missing pack keeps its name: its folder may come back.
fn new_folder(conn: &Mutex<Connection>, root: &Path, slug: &str) -> Result<(String, PathBuf), String> {
    let failed = |e: io::Error| format!("Could not make a folder in {}: {e}", root.display());
    fs::create_dir_all(root).map_err(failed)?;
    for n in 1..1000 {
        let name = if n == 1 { slug.to_owned() } else { format!("{slug}-{n}") };
        let taken: bool = sql(locked(conn)?.query_row(
            "SELECT EXISTS (SELECT 1 FROM packs WHERE dir_name = ?1 COLLATE NOCASE)",
            [&name],
            |r| r.get(0),
        ))?;
        if taken {
            continue;
        }
        let dir = root.join(&name);
        match fs::create_dir(&dir) {
            Ok(()) => return Ok((name, dir)),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(failed(e)),
        }
    }
    Err(format!("There are too many packs called {slug}."))
}

/// A file to copy into a new pack.
pub struct Import {
    pub from: PathBuf,
    pub role: String,
}

/// `name`, or `name (2)` and so on when the pack has one already. Compared
/// without case, as Windows and macOS do.
fn free_name(taken: &mut HashSet<String>, name: &str) -> String {
    let (stem, ext) = match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => (stem, format!(".{ext}")),
        _ => (name, String::new()),
    };
    // Room for "sources/", a number and ".txt" in the 300 of a request.
    let stem: String = stem.chars().take(120).collect();
    let mut free = format!("{stem}{ext}");
    let mut n = 2;
    while !taken.insert(free.to_lowercase()) {
        free = format!("{stem} ({n}){ext}");
        n += 1;
    }
    free
}

/// Copy `files` into `dir`/sources, with the text of Word and PowerPoint
/// files beside them, and say what Claude should read.
fn copy_sources(dir: &Path, files: &[Import]) -> Result<Vec<Source>, String> {
    let mut taken = HashSet::new();
    let mut sources = Vec::new();
    for file in files {
        let original = file.from.file_name().map(|n| one_line(&n.to_string_lossy())).unwrap_or_default();
        let name = free_name(&mut taken, original.trim_start_matches('.'));
        let copy = dir.join("sources").join(&name);
        fs::copy(&file.from, &copy).map_err(|e| match e.kind() {
            io::ErrorKind::NotFound => format!("{original} isn't there any more. Remove it and add it again."),
            _ => format!("Could not copy {original}: {e}"),
        })?;
        let kind = extension(&copy);
        let read = if kind == "docx" || kind == "pptx" {
            let opened = fs::File::open(&copy).map_err(|e| format!("Could not read {original}: {e}"))?;
            let found = extract(&kind, io::BufReader::new(opened)).map_err(|e| format!("{original} {e}"))?;
            let text = free_name(&mut taken, &format!("{name}.txt"));
            fs::write(dir.join("sources").join(&text), found.text)
                .map_err(|e| format!("Could not write {text}: {e}"))?;
            text
        } else {
            name
        };
        sources.push(Source { file: format!("sources/{read}"), role: file.role.clone() });
    }
    Ok(sources)
}

/// Make a folder, let `fill` put the pack's files into it, and list it. The
/// folder goes again when anything fails.
fn make(
    conn: &Mutex<Connection>,
    root: &Path,
    title: &str,
    status: &str,
    fill: impl FnOnce(&Path) -> Result<Request, String>,
) -> Result<String, String> {
    let now = now(conn)?;
    let (name, dir) = new_folder(conn, root, &slug(title))?;
    let made = (|| {
        for folder in FOLDERS {
            fs::create_dir_all(dir.join(folder)).map_err(|e| format!("Could not make {folder}: {e}"))?;
        }
        let req = fill(&dir)?;
        write_json(&dir.join(REQUEST_FILE), &req)?;
        let pack = PackFile::new(Uuid::new_v4().to_string(), &req, status, now);
        write_json(&dir.join(PACK_FILE), &pack)?;
        put_row(&*locked(conn)?, &pack, &name)?;
        Ok(pack.id)
    })();
    if made.is_err() {
        let _ = fs::remove_dir_all(&dir);
    }
    made
}

/// Make a pack from what New pack asks for and copies of `files`. Returns its
/// id.
pub fn create(conn: &Mutex<Connection>, root: &Path, req: Request, files: &[Import]) -> Result<String, String> {
    // Before anything is copied.
    let mut req = req.checked_job()?;
    check_source_count(files.len())?;
    check_not_only_context(files.iter().map(|f| f.role.as_str()))?;
    req.version = if files.iter().any(|f| f.role == CONTEXT) { 2 } else { 1 };
    make(conn, root, &req.title.clone(), NEW, |dir| {
        req.sources = copy_sources(dir, files)?;
        req.check_sources(dir)?;
        Ok(req)
    })
}

/// Add a pack that was made somewhere else: `pack` is its pack.json, and
/// `fill` puts its files into the new folder. Returns its id, a new one.
pub fn adopt(
    conn: &Mutex<Connection>,
    root: &Path,
    req: Request,
    pack: PackFile,
    fill: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<String, String> {
    let req = req.checked_job()?;
    let made = make(conn, root, &req.title.clone(), &pack.status, |dir| {
        fill(dir)?;
        req.check_sources(dir)?;
        Ok(req)
    })?;
    update(conn, root, &made, |new| {
        new.created = pack.created;
        new.checks = pack.checks;
        Ok(())
    })?;
    Ok(made)
}

/// Make a finished pack from a folder like fixtures/bicycles.
#[cfg(debug_assertions)]
pub fn create_example(conn: &Mutex<Connection>, root: &Path, from: &Path) -> Result<String, String> {
    let raw = fs::read_to_string(from.join(REQUEST_FILE)).map_err(|e| e.to_string())?;
    let req: Request = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    let req = req.checked_job()?;
    make(conn, root, &req.title.clone(), READY, |dir| {
        for folder in ["out", "sources"] {
            for file in list_files(&from.join(folder))? {
                fs::copy(from.join(folder).join(&file.path), dir.join(folder).join(&file.path))
                    .map_err(|e| format!("Could not copy {}: {e}", file.path))?;
            }
        }
        Ok(req)
    })
}

/// Replace a pack's request.json, and bring pack.json and the list in step.
/// `req` is one the pack had, perhaps with other languages. Its files may be
/// gone by now: that must not keep anyone from changing the pack or undoing
/// a change.
pub fn write_request(conn: &Mutex<Connection>, root: &Path, id: &str, req: Request) -> Result<(), String> {
    let dir = pack_dir(conn, root, id)?;
    let req = req.checked_job()?;
    let now = now(conn)?;
    update(conn, root, id, |pack| {
        pack.take(&req, now);
        write_json(&dir.join(REQUEST_FILE), &req)
    })
}

/// Change a pack's pack.json, and bring the list in step.
pub fn update(
    conn: &Mutex<Connection>,
    root: &Path,
    id: &str,
    change: impl FnOnce(&mut PackFile) -> Result<(), String>,
) -> Result<(), String> {
    let dir = pack_dir(conn, root, id)?;
    let mut pack = match read_pack(&dir) {
        Found::Pack(pack) if pack.id == id => pack,
        _ => return Err("This pack's pack.json can't be read.".into()),
    };
    change(&mut pack)?;
    write_json(&dir.join(PACK_FILE), &pack)?;
    let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or_default();
    put_row(&*locked(conn)?, &pack, name)
}

/// What the user can change about a pack without Claude.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Details {
    pub title: String,
    pub subject: String,
    pub exam_date: Option<String>,
}

/// Change a pack's details, in both of its files or in neither. Its folder
/// keeps its name.
pub fn edit(conn: &Mutex<Connection>, root: &Path, id: &str, details: Details) -> Result<(), String> {
    let path = pack_dir(conn, root, id)?.join(REQUEST_FILE);
    let old: Request = read_json(path.parent().unwrap_or(root), REQUEST_FILE)?;
    let Details { title, subject, exam_date } = details;
    let new = Request { title, subject, exam_date, ..old.clone() }.checked_job()?;
    let now = now(conn)?;
    write_json(&path, &new)?;
    let written = update(conn, root, id, |pack| {
        pack.title = new.title.clone();
        pack.subject = new.subject.clone();
        pack.exam_date = new.exam_date.clone();
        pack.updated = now;
        Ok(())
    });
    if written.is_err() {
        let _ = write_json(&path, &old);
    }
    written
}

/// The job and what Claude wrote, for `checkPack` (src/lib/pack/validate.ts):
/// its `RawPack`. A file that isn't there is None.
#[derive(Debug, PartialEq, Serialize)]
pub struct RawPack {
    pub request: String,
    pub guide: Option<String>,
    pub exercises: Option<String>,
    pub coverage: Option<String>,
    pub glossary: Option<String>,
    pub result: Option<String>,
}

/// Far more than a pack's largest output.
const MAX_OUTPUT: u64 = 10 * 1024 * 1024;

/// The text of one of the files below; None when it isn't there.
fn read_output(dir: &Path, rel: &str) -> Result<Option<String>, String> {
    if fs::symlink_metadata(dir.join(rel)).is_err_and(|e| e.kind() == io::ErrorKind::NotFound) {
        return Ok(None);
    }
    let size = fs::metadata(find_file(dir, rel)?.real).map_err(|e| e.to_string())?.len();
    if size > MAX_OUTPUT {
        return Err(format!("{rel} is too large to check."));
    }
    Ok(Some(String::from_utf8_lossy(&read_file(dir, rel)?).into_owned()))
}

const GUIDE_FILE: &str = "out/guide.md";
const EXERCISES_FILE: &str = "out/exercises.json";
const COVERAGE_FILE: &str = "out/coverage.json";

pub fn read_exercises(dir: &Path) -> Result<Option<String>, String> {
    read_output(dir, EXERCISES_FILE)
}

/// What the overlay shows of a pack's study guide: its text, and which parts
/// explain which exercises.
#[derive(Debug, PartialEq, Serialize)]
pub struct Guide {
    pub guide: Option<String>,
    pub coverage: Option<String>,
}

pub fn read_guide(dir: &Path) -> Result<Guide, String> {
    Ok(Guide { guide: read_output(dir, GUIDE_FILE)?, coverage: read_output(dir, COVERAGE_FILE)? })
}

pub fn read_outputs(dir: &Path) -> Result<RawPack, String> {
    let read = |rel: &str| read_output(dir, rel);
    Ok(RawPack {
        request: read(REQUEST_FILE)?.ok_or("This pack's request.json is missing.")?,
        guide: read(GUIDE_FILE)?,
        exercises: read(EXERCISES_FILE)?,
        coverage: read(COVERAGE_FILE)?,
        glossary: read("out/glossary.json")?,
        result: read("out/result.json")?,
    })
}

// ---- deleting and moving -----------------------------------------------------------

/// To the recycle bin. A drive without one is an error, never a real delete.
pub fn to_trash(path: &Path) -> Result<(), String> {
    #[allow(unused_mut)]
    let mut bin = trash::TrashContext::default();
    #[cfg(target_os = "macos")]
    {
        // The default asks Finder, which needs a permission of its own.
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        bin.set_delete_method(DeleteMethod::NsFileManager);
    }
    bin.delete(path).map_err(|e| format!("Could not move {} to the recycle bin: {e}", path.display()))
}

/// Delete a pack: its folder through `trash`, its row and scores for good. A
/// missing pack only leaves the list.
pub fn delete(
    conn: &Mutex<Connection>,
    root: &Path,
    id: &str,
    trash: impl FnOnce(&Path) -> Result<(), String>,
) -> Result<(), String> {
    // Another pack may have this one's folder name by now.
    rescan(conn, root)?;
    if let Some(dir) = find_dir(conn, root, id)? {
        trash(&dir)?;
    }
    sql(locked(conn)?.execute("DELETE FROM packs WHERE id = ?1", [id]))?;
    Ok(())
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Moved {
    /// How many packs moved.
    pub packs: usize,
    /// Old copies on another drive that could not go to the recycle bin.
    pub left: Vec<String>,
}

/// Move every pack from one packs folder to another. All of them move or none
/// do: `commit` stores the new folder once every pack is there, and before
/// that anything that fails is undone. Between two drives packs are copied,
/// and the old copies go to `trash` at the very end.
pub fn move_all(
    from: &Path,
    to: &Path,
    commit: impl FnOnce() -> Result<(), String>,
    trash: impl Fn(&Path) -> Result<(), String>,
) -> Result<Moved, String> {
    let real_to = to.canonicalize().map_err(|e| format!("Could not open {}: {e}", to.display()))?;
    if let Ok(real_from) = from.canonicalize() {
        if real_to == real_from {
            return Err("Your packs are already in that folder.".into());
        }
        if real_to.starts_with(&real_from) {
            return Err("That folder is inside the packs folder. Choose one outside it.".into());
        }
    }
    let names: Vec<String> =
        folders(from)?.into_iter().filter(|n| !matches!(read_pack(&from.join(n)), Found::Nothing)).collect();
    if let Some(name) = names.iter().find(|n| fs::symlink_metadata(to.join(n)).is_ok()) {
        return Err(format!("There is already something called {name} in {}. Nothing was moved.", to.display()));
    }

    let mut done: Vec<(&str, bool)> = Vec::new();
    let moved = names
        .iter()
        .try_for_each(|name| {
            let copied = move_dir(&from.join(name), &to.join(name)).map_err(|e| format!("Could not move {name}: {e}."))?;
            done.push((name, copied));
            Ok(())
        })
        .and_then(|()| commit());
    if let Err(e) = moved {
        let stuck: Vec<&str> = done
            .iter()
            .filter(|(name, copied)| {
                let undone = if *copied { fs::remove_dir_all(to.join(name)) } else { fs::rename(to.join(name), from.join(name)) };
                // A copy that stays behind is only clutter; the original is still in place.
                undone.is_err() && !copied
            })
            .map(|(name, _)| *name)
            .collect();
        return Err(if stuck.is_empty() {
            format!("{e} Nothing was moved.")
        } else {
            format!("{e} These are in {} now and could not be moved back: {}.", to.display(), stuck.join(", "))
        });
    }
    let left = done
        .iter()
        .filter(|(name, copied)| *copied && trash(&from.join(name)).is_err())
        .map(|(name, _)| from.join(name).display().to_string())
        .collect();
    Ok(Moved { packs: names.len(), left })
}

/// Move a folder. Returns whether it had to be copied (to another drive); the
/// original is then still there.
fn move_dir(from: &Path, to: &Path) -> io::Result<bool> {
    match fs::rename(from, to) {
        Ok(()) => Ok(false),
        // Only then: after another error (a file in use) a copy would be fine,
        // but the original could not be removed afterwards.
        Err(e) if is_other_drive(&e) => match copy_dir(from, to) {
            Ok(()) => Ok(true),
            Err(e) => {
                let _ = fs::remove_dir_all(to);
                Err(e)
            }
        },
        Err(e) => Err(e),
    }
}

/// ERROR_NOT_SAME_DEVICE on Windows, EXDEV elsewhere.
fn is_other_drive(e: &io::Error) -> bool {
    e.raw_os_error() == Some(if cfg!(windows) { 17 } else { 18 })
}

/// Everything in `from`, hidden files too. A link is an error: copying would
/// drop it, and the original goes to the recycle bin.
fn copy_dir(from: &Path, to: &Path) -> io::Result<()> {
    fs::create_dir(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        let target = to.join(entry.file_name());
        if kind.is_dir() {
            copy_dir(&entry.path(), &target)?;
        } else if kind.is_file() {
            fs::copy(entry.path(), target)?;
        } else {
            let name = entry.file_name();
            return Err(io::Error::other(format!("{} is a link, which can't go to another drive", name.to_string_lossy())));
        }
    }
    Ok(())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::extract::tests::docx_with;

    /// A packs folder and a folder of materials that go when the test ends.
    struct Desk {
        top: PathBuf,
        root: PathBuf,
        conn: Mutex<Connection>,
    }

    impl Desk {
        fn new() -> Self {
            let top = std::env::temp_dir().join(format!("prep-test-{}", Uuid::new_v4()));
            fs::create_dir_all(top.join("materials")).unwrap();
            let conn = Connection::open_in_memory().unwrap();
            conn.pragma_update(None, "foreign_keys", "ON").unwrap();
            crate::db::migrate(&conn).unwrap();
            Self { root: top.join("packs"), top, conn: Mutex::new(conn) }
        }

        fn material(&self, name: &str, bytes: &[u8]) -> Import {
            let from = self.top.join("materials").join(name);
            fs::write(&from, bytes).unwrap();
            Import { from, role: "notes".into() }
        }

        fn pack(&self, title: &str) -> String {
            create(&self.conn, &self.root, request(title), &[self.material("a.txt", b"a")]).unwrap()
        }

        fn dir(&self, id: &str) -> PathBuf {
            pack_dir(&self.conn, &self.root, id).unwrap()
        }

        fn rescan(&self) -> bool {
            rescan(&self.conn, &self.root).unwrap()
        }

        fn row(&self, id: &str) -> Row {
            rows(&self.conn).unwrap().remove(id).expect("listed")
        }

        fn count(&self) -> usize {
            rows(&self.conn).unwrap().len()
        }

        fn edit_pack(&self, dir: &Path, change: impl FnOnce(&mut Json)) {
            let path = dir.join(PACK_FILE);
            let mut json: Json = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
            change(&mut json);
            fs::write(path, json.to_string()).unwrap();
        }
    }

    /// For the tests of runs.rs: a pack, and what is needed to work with it.
    #[test]
    fn details_change_in_both_files_or_in_neither() {
        with_pack(|conn, root, id| {
            let dir = pack_dir(conn, root, id).unwrap();
            let details = |title: &str, date: Option<&str>| Details {
                title: title.into(),
                subject: " Technik ".into(),
                exam_date: date.map(Into::into),
            };
            let before: Request = read_json(&dir, REQUEST_FILE).unwrap();
            edit(conn, root, id, details("  Das\nVelo ", Some("2027-01-20"))).unwrap();
            let (req, pack) = (read_json::<Request>(&dir, REQUEST_FILE).unwrap(), read_pack_file(&dir).unwrap());
            assert_eq!((req.title.as_str(), req.subject.as_str()), ("Das Velo", "Technik"));
            assert_eq!((&pack.title, &pack.subject, &pack.exam_date), (&req.title, &req.subject, &req.exam_date));
            assert_eq!((req.sources, req.wishes, pack.language), (before.sources, before.wishes, before.language.code));
            assert_eq!(pack_dir(conn, root, id).unwrap(), dir, "its folder stays");
            assert!(!rescan(conn, root).unwrap(), "the list is in step");
            for wrong in [details(" ", None), details("x", Some("soon")), details(&"x".repeat(300), None)] {
                assert!(edit(conn, root, id, wrong).is_err());
            }
            // pack.json can't be read: request.json is as before.
            fs::write(dir.join(PACK_FILE), "{").unwrap();
            assert!(edit(conn, root, id, details("Other", None)).is_err());
            assert_eq!(read_json::<Request>(&dir, REQUEST_FILE).unwrap().title, "Das Velo");
        });
    }

    pub(crate) fn with_pack(test: impl FnOnce(&Mutex<Connection>, &Path, &str)) {
        let desk = Desk::new();
        let id = desk.pack("Recht");
        test(&desk.conn, &desk.root, &id);
    }

    impl Drop for Desk {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.top);
        }
    }

    fn lang(code: &str) -> LanguageRef {
        LanguageRef { code: code.into(), name: code.into() }
    }

    fn request(title: &str) -> Request {
        Request {
            format: "prep-request".into(),
            version: 1,
            title: title.into(),
            subject: "W&G".into(),
            language: lang("de-CH"),
            terms_language: Some(lang("en-GB")),
            depth: "normal".into(),
            exercise_amount: "more".into(),
            outputs: Outputs { guide: true, exercises: true },
            wishes: " kurz\nbitte ".into(),
            exam_date: Some("2026-12-04".into()),
            sources: vec![],
        }
    }

    fn fixture() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/bicycles")
    }

    fn names(dir: &Path) -> Vec<String> {
        list_files(dir).unwrap().into_iter().map(|f| f.path).collect()
    }

    #[test]
    fn a_new_pack_is_a_folder_as_the_spec_says() {
        let desk = Desk::new();
        let files = [
            Import { role: "objectives".into(), ..desk.material("Lernziele.pdf", b"%PDF") },
            desk.material("Notizen.docx", &docx_with("<w:p><w:t>Prämie</w:t></w:p>")),
        ];
        let id = create(&desk.conn, &desk.root, request("  Übungen\nVersicherungen "), &files).unwrap();
        let dir = desk.dir(&id);
        assert_eq!(dir, desk.root.join("uebungen-versicherungen"));
        for folder in ["sources", "work", "out", "export"] {
            assert!(dir.join(folder).is_dir(), "{folder}");
        }
        assert_eq!(
            names(&dir),
            ["pack.json", "request.json", "sources/Lernziele.pdf", "sources/Notizen.docx", "sources/Notizen.docx.txt"]
        );
        assert_eq!(fs::read_to_string(dir.join("sources/Notizen.docx.txt")).unwrap(), "Prämie");

        let req: Json = serde_json::from_slice(&read_file(&dir, "request.json").unwrap()).unwrap();
        assert_eq!(
            req,
            serde_json::json!({
                "format": "prep-request", "version": 1,
                "title": "Übungen Versicherungen", "subject": "W&G",
                "language": { "code": "de-CH", "name": "de-CH" },
                "termsLanguage": { "code": "en-GB", "name": "en-GB" },
                "depth": "normal", "exerciseAmount": "more",
                "outputs": { "guide": true, "exercises": true },
                "wishes": "kurz\nbitte", "examDate": "2026-12-04",
                "sources": [
                    { "file": "sources/Lernziele.pdf", "role": "objectives" },
                    { "file": "sources/Notizen.docx.txt", "role": "notes" },
                ],
            })
        );
        let Found::Pack(pack) = read_pack(&dir) else { panic!("no pack.json") };
        assert_eq!((pack.id.as_str(), pack.status.as_str(), pack.language.as_str()), (id.as_str(), NEW, "de-CH"));
        assert!(desk.row(&id) == Row::of(&pack, "uebungen-versicherungen"));
        // The row is what a rescan would write: nothing to change, now or after a restart.
        assert!(!desk.rescan());
        assert!(pack.created.len() == 20 && pack.created.ends_with('Z'), "{}", pack.created);
    }

    #[test]
    fn files_can_be_only_context_but_not_all_of_them() {
        let desk = Desk::new();
        let context = || Import { role: CONTEXT.into(), ..desk.material("Old exam.pdf", b"%PDF") };
        let id = create(&desk.conn, &desk.root, request("a"), &[desk.material("a.txt", b"a"), context()]).unwrap();
        let req: Request = serde_json::from_slice(&read_file(&desk.dir(&id), REQUEST_FILE).unwrap()).unwrap();
        assert_eq!((req.version, req.sources[1].role.as_str()), (2, CONTEXT));
        // It can be changed and shared like any other.
        write_request(&desk.conn, &desk.root, &id, req).unwrap();

        let err = create(&desk.conn, &desk.root, request("b"), &[context()]).unwrap_err();
        assert!(err.contains("only context"), "{err}");
        assert_eq!(desk.count(), 1);
    }

    #[test]
    fn a_pack_that_fails_leaves_nothing_behind() {
        let desk = Desk::new();
        let good = desk.material("a.txt", b"a");
        let gone = Import { from: desk.top.join("gone.pdf"), role: "notes".into() };
        let err = create(&desk.conn, &desk.root, request("x"), &[good, gone]).unwrap_err();
        assert!(err.starts_with("gone.pdf isn't there"), "{err}");
        let err = create(&desk.conn, &desk.root, request("x"), &[desk.material("b.docx", b"no")]).unwrap_err();
        assert!(err.starts_with("b.docx can't be opened"), "{err}");
        let err = create(&desk.conn, &desk.root, request("x"), &[Import { role: "evil".into(), ..desk.material("a.txt", b"a") }]);
        assert!(err.is_err());
        assert_eq!(folders(&desk.root).unwrap(), Vec::<String>::new());
        assert_eq!(desk.count(), 0);
    }

    #[test]
    fn a_request_that_is_not_right_is_refused() {
        let check = |change: fn(&mut Request)| {
            let mut req = request("x");
            change(&mut req);
            req.checked_job()
        };
        assert!(check(|_| ()).is_ok());
        assert!(check(|r| r.title = "ä".repeat(200)).is_ok());
        assert!(check(|r| r.exam_date = None).is_ok());
        assert!(check(|r| r.language.code = "auto".into()).is_ok());
        assert!(check(|r| r.title = " \n\u{feff}".into()).is_err());
        assert!(check(|r| r.title = "ä".repeat(201)).is_err());
        // As JavaScript counts: an emoji is two.
        assert!(check(|r| r.title = "😀".repeat(101)).is_err());
        assert!(check(|r| r.subject = "x".repeat(101)).is_err());
        assert!(check(|r| r.wishes = "x".repeat(4001)).is_err());
        assert!(check(|r| r.depth = "deep".into()).is_err());
        assert!(check(|r| r.exercise_amount = "all".into()).is_err());
        assert!(check(|r| r.exam_date = Some("4.12.2026".into())).is_err());
        assert!(check(|r| r.outputs = Outputs { guide: false, exercises: false }).is_err());
        assert!(check(|r| r.version = 3).is_err());
        for code in ["", "DE", "de-ch", "de_CH", "de-CHE", "d", "deut", "de-", "de-CH\n"] {
            let mut req = request("x");
            req.language.code = code.into();
            assert!(req.checked_job().is_err(), "{code:?}");
        }
        let extra = r#"{"code":"de","name":"Deutsch","path":"C:/"}"#;
        assert!(serde_json::from_str::<LanguageRef>(extra).is_err());
    }

    #[test]
    fn the_fixtures_request_reads_and_writes_the_same() {
        let raw: Json = serde_json::from_str(&fs::read_to_string(fixture().join("request.json")).unwrap()).unwrap();
        let req: Request = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(serde_json::to_value(req.checked_job().unwrap()).unwrap(), raw);
    }

    #[test]
    fn the_example_is_a_ready_pack() {
        let desk = Desk::new();
        let id = create_example(&desk.conn, &desk.root, &fixture()).unwrap();
        assert_eq!(desk.row(&id).status, READY);
        let files = names(&desk.dir(&id));
        for file in ["coverage", "exercises", "glossary", "result"] {
            assert!(files.contains(&format!("out/{file}.json")), "{file}");
        }
        assert!(files.contains(&"out/guide.md".to_string()));
        assert!(!files.iter().any(|f| f.contains(".gitkeep")));
        // Once more is a second pack, not the same one again.
        assert_ne!(create_example(&desk.conn, &desk.root, &fixture()).unwrap(), id);
        assert_eq!(desk.count(), 2);
    }

    #[test]
    fn folder_names_are_plain_and_never_taken() {
        for (title, want) in [
            ("Versicherungen", "versicherungen"),
            ("Übungen: Löhne & Gehälter – Teil 2!", "uebungen-loehne-gehaelter-teil-2"),
            ("L'économie française", "leconomie-francaise"),
            ("U\u{308}bung", "ubung"),
            ("../../etc/passwd", "etc-passwd"),
            ("日本語", "pack"),
            ("NUL", "pack-nul"),
            ("Com1", "pack-com1"),
            ("COM10", "com10"),
        ] {
            assert_eq!(slug(title), want, "{title}");
            assert!(is_folder_name(&slug(title)), "{title}");
        }
        assert_eq!(slug(&"ab ".repeat(40)).len(), 59);

        let desk = Desk::new();
        let first = desk.pack("Recht");
        assert!(desk.dir(&desk.pack("recht")).ends_with("recht-2"));
        // A missing pack's name stays free for it, a stranger's folder is left alone.
        fs::rename(desk.dir(&first), desk.top.join("elsewhere")).unwrap();
        fs::create_dir(desk.root.join("recht-3")).unwrap();
        assert!(desk.dir(&desk.pack("Recht")).ends_with("recht-4"));
    }

    #[test]
    fn materials_with_the_same_name_are_both_kept() {
        let mut taken = HashSet::new();
        assert_eq!(free_name(&mut taken, "Notes.pdf"), "Notes.pdf");
        assert_eq!(free_name(&mut taken, "notes.PDF"), "notes (2).PDF");
        assert_eq!(free_name(&mut taken, "Notes.pdf"), "Notes (3).pdf");
        assert_eq!(free_name(&mut taken, "README"), "README");
        let long = free_name(&mut taken, &format!("{}.docx", "ä".repeat(250)));
        assert!(long.ends_with("ä.docx") && js_len(&format!("sources/{long} (12).txt")) < 300);
    }

    #[test]
    fn renamed_missing_and_returning_folders_are_followed() {
        let desk = Desk::new();
        let id = desk.pack("Recht");
        sql(locked(&desk.conn).unwrap().execute("INSERT INTO practice VALUES (?1, 'A1', '{}')", [&id])).unwrap();

        fs::rename(desk.root.join("recht"), desk.root.join("Recht HS26")).unwrap();
        assert!(desk.rescan());
        assert!(desk.dir(&id).ends_with("Recht HS26"));

        fs::rename(desk.root.join("Recht HS26"), desk.top.join("away")).unwrap();
        assert!(desk.rescan());
        assert_eq!(desk.row(&id).status, MISSING);
        assert_eq!(pack_dir(&desk.conn, &desk.root, &id).unwrap_err(), GONE);
        assert!(!desk.rescan());

        fs::rename(desk.top.join("away"), desk.root.join("zurück")).unwrap();
        assert!(desk.rescan());
        assert_eq!(desk.row(&id).status, NEW);
        let practice: i64 =
            locked(&desk.conn).unwrap().query_row("SELECT COUNT(*) FROM practice", [], |r| r.get(0)).unwrap();
        assert_eq!(practice, 1);
    }

    #[test]
    fn the_whole_packs_folder_can_go_and_come_back() {
        let desk = Desk::new();
        let id = desk.pack("Recht");
        fs::rename(&desk.root, desk.top.join("unplugged")).unwrap();
        assert!(desk.rescan());
        assert_eq!(desk.row(&id).status, MISSING);
        assert!(!desk.root.exists(), "a scan makes no folders");
        fs::rename(desk.top.join("unplugged"), &desk.root).unwrap();
        assert!(desk.rescan());
        assert_eq!(desk.row(&id).status, NEW);
    }

    #[test]
    fn folders_that_swap_names_stay_the_packs_they_are() {
        let desk = Desk::new();
        let (a, b) = (desk.pack("A"), desk.pack("B"));
        fs::rename(desk.root.join("a"), desk.root.join("tmp")).unwrap();
        fs::rename(desk.root.join("b"), desk.root.join("a")).unwrap();
        fs::rename(desk.root.join("tmp"), desk.root.join("b")).unwrap();
        assert!(desk.rescan());
        assert!(desk.dir(&a).ends_with("b") && desk.dir(&b).ends_with("a"));

        // A's folder goes, and B's takes its name.
        fs::rename(desk.root.join("b"), desk.top.join("away")).unwrap();
        fs::rename(desk.root.join("a"), desk.root.join("b")).unwrap();
        assert!(desk.rescan());
        assert!(desk.dir(&b).ends_with("b"));
        assert_eq!(desk.row(&a).status, MISSING);
        assert!(pack_dir(&desk.conn, &desk.root, &a).is_err());
        assert!(!desk.rescan());
    }

    #[test]
    fn a_copied_folder_becomes_a_pack_of_its_own() {
        let desk = Desk::new();
        let id = desk.pack("Recht");
        let session = Uuid::new_v4().to_string();
        desk.edit_pack(&desk.dir(&id), |p| p["sessionId"] = Json::from(session.as_str()));
        // Sorts before the original, which still keeps its id.
        copy_dir(&desk.root.join("recht"), &desk.root.join("a copy")).unwrap();
        assert!(desk.rescan());
        assert_eq!(desk.count(), 2);
        assert!(desk.dir(&id).ends_with("recht"));
        assert_eq!(desk.row(&id).session_id, Some(session));
        let Found::Pack(copy) = read_pack(&desk.root.join("a copy")) else { panic!() };
        assert_ne!(copy.id, id);
        assert_eq!(copy.session_id, None);
        assert!(!desk.rescan());
    }

    #[test]
    fn a_pack_json_from_elsewhere_is_checked() {
        let desk = Desk::new();
        let dir = desk.root.join("shared");
        let put = |change: fn(&mut Json)| {
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            let pack = PackFile::new("shared-1".into(), &request("Geteilt"), READY, "2026-11-01T00:00:00Z".into());
            write_json(&dir.join(PACK_FILE), &pack).unwrap();
            desk.edit_pack(&dir, change);
            read_pack(&dir)
        };
        for bad in [
            (|p| p["id"] = Json::from("../../x")) as fn(&mut Json),
            |p| p["id"] = Json::from(""),
            |p| p["title"] = Json::from(" "),
            |p| p["language"] = Json::from("klingon"),
            |p| p["format"] = Json::from("other"),
            |p| p["version"] = Json::from(2),
        ] {
            assert!(matches!(put(bad), Found::Unreadable));
            assert!(!desk.rescan());
        }
        let Found::Pack(pack) = put(|p| {
            p["sessionId"] = Json::from("x\" & calc.exe");
            p["status"] = Json::from("running");
            p["examDate"] = Json::from("soon");
            p["title"] = Json::from("Ge\nteilt");
        }) else {
            panic!()
        };
        assert_eq!((pack.session_id, pack.exam_date, pack.status.as_str()), (None, None, NEW));
        assert_eq!(pack.title, "Ge teilt");
        assert!(desk.rescan());
        assert_eq!(desk.row("shared-1").title, "Ge teilt");
    }

    #[test]
    fn a_pack_json_that_cannot_be_read_does_not_make_the_pack_missing() {
        let desk = Desk::new();
        let id = desk.pack("Recht");
        let file = desk.dir(&id).join(PACK_FILE);
        fs::write(&file, "{ half").unwrap();
        assert!(!desk.rescan());
        assert_eq!(desk.row(&id).status, NEW);
        // Deleted, it is no pack any more.
        fs::remove_file(&file).unwrap();
        assert!(desk.rescan());
        assert_eq!(desk.row(&id).status, MISSING);
    }

    #[test]
    fn nothing_outside_the_pack_can_be_reached() {
        let desk = Desk::new();
        let dir = desk.dir(&desk.pack("Recht"));
        fs::write(desk.top.join("secret.txt"), "s").unwrap();
        assert_eq!(read_file(&dir, "sources/a.txt").unwrap(), b"a");
        for rel in [
            "", ".", "..", "/", "../../secret.txt", "sources/../../../secret.txt", "sources\\..\\..\\..\\secret.txt",
            "/etc/passwd", "C:/Windows/win.ini", "C:secret.txt", "sources/a.txt::$DATA", "sources//a.txt", "sources/",
            "sources/a.txt\0", "NUL", "missing.txt", "sources",
        ] {
            assert!(read_file(&dir, rel).is_err(), "{rel:?}");
        }
        // Nor through a folder name that got into the database some other way.
        for name in ["..", ".", "", ".hidden", "a/b", "a\\b", "C:", "C:\\", ":x"] {
            assert!(!is_folder_name(name), "{name:?}");
        }
    }

    /// A folder link. On Windows a junction, which needs no special rights.
    fn link_dir(link: &Path, target: &Path) {
        #[cfg(windows)]
        {
            let made = std::process::Command::new("cmd")
                .args(["/d", "/c", "mklink", "/J"])
                .args([link, target])
                .output()
                .unwrap();
            assert!(made.status.success(), "{made:?}");
        }
        #[cfg(not(windows))]
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[test]
    fn links_out_of_a_pack_are_not_followed() {
        let desk = Desk::new();
        let id = desk.pack("Recht");
        let dir = desk.dir(&id);
        let outside = desk.top.join("outside");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "s").unwrap();
        link_dir(&dir.join("work").join("link"), &outside);
        assert_eq!(fs::read(dir.join("work/link/secret.txt")).unwrap(), b"s", "the link works");
        assert!(read_file(&dir, "work/link/secret.txt").is_err());
        assert!(!names(&dir).iter().any(|f| f.contains("secret")));
        assert!(copy_dir(&dir, &desk.top.join("copy")).is_err());

        // A linked folder in the packs folder is not a pack, nor is one that became a link.
        copy_dir(&desk.root.join("recht").join("sources"), &outside.join("sources")).unwrap();
        fs::copy(dir.join(PACK_FILE), outside.join(PACK_FILE)).unwrap();
        fs::rename(&dir, desk.top.join("away")).unwrap();
        link_dir(&desk.root.join("recht"), &outside);
        assert!(pack_dir(&desk.conn, &desk.root, &id).is_err());
        assert!(desk.rescan());
        assert_eq!(desk.row(&id).status, MISSING);
        // Unlinked before the test's folder goes.
        let unlink = |p: PathBuf| if cfg!(windows) { fs::remove_dir(p) } else { fs::remove_file(p) };
        unlink(desk.root.join("recht")).unwrap();
        unlink(desk.top.join("away").join("work").join("link")).unwrap();
    }

    #[test]
    fn only_documents_are_opened() {
        let desk = Desk::new();
        let dir = desk.dir(&desk.pack("Recht"));
        for name in ["x.bat", "x.lnk", "x.html", "x.PDF", "x", "x.pdf.exe"] {
            fs::write(dir.join("out").join(name), "x").unwrap();
        }
        assert!(find_openable(&dir, "sources/a.txt").unwrap().ends_with("a.txt"));
        assert!(find_openable(&dir, "out/x.PDF").is_ok());
        for rel in ["out/x.bat", "out/x.lnk", "out/x.html", "out/x", "out/x.pdf.exe", "out", "../x.pdf"] {
            assert!(find_openable(&dir, rel).is_err(), "{rel}");
        }
    }

    #[test]
    fn hidden_files_are_not_listed() {
        let desk = Desk::new();
        let dir = desk.dir(&desk.pack("Recht"));
        fs::create_dir_all(dir.join("work/.history/1")).unwrap();
        fs::write(dir.join("work/.history/1/guide.md"), "x").unwrap();
        fs::write(dir.join("work/objectives.md"), "abc").unwrap();
        let files = list_files(&dir).unwrap();
        assert_eq!(names(&dir), ["pack.json", "request.json", "sources/a.txt", "work/objectives.md"]);
        assert!(files[3].size == 3 && files[3].modified > 1_700_000_000_000);
    }

    #[test]
    fn a_new_request_updates_the_pack_and_the_list() {
        let desk = Desk::new();
        let id = desk.pack("Recht");
        let dir = desk.dir(&id);
        let mut req: Request = serde_json::from_slice(&read_file(&dir, REQUEST_FILE).unwrap()).unwrap();
        req.language = lang("en-GB");
        req.terms_language = None;
        req.title = "Law".into();
        write_request(&desk.conn, &desk.root, &id, req.clone()).unwrap();
        let row = desk.row(&id);
        assert_eq!((row.title.as_str(), row.language.as_str(), row.terms_language.as_deref()), ("Law", "en-GB", None));
        assert!(dir.ends_with("recht") && !desk.rescan(), "the folder keeps its name");

        let bad = Request { title: " ".into(), ..req.clone() };
        assert!(write_request(&desk.conn, &desk.root, &id, bad).is_err());
        for file in ["../x", "pack.json", "sources/gone.pdf", "sources", "sources/../pack.json"] {
            let bad = Request { sources: vec![Source { file: file.into(), role: "notes".into() }], ..req.clone() };
            assert!(bad.check_sources(&dir).is_err(), "{file}");
        }
        assert!(Request { sources: vec![], ..req.clone() }.check_sources(&dir).is_err());
        assert!(write_request(&desk.conn, &desk.root, "no-such-pack", req).is_err());
        assert_eq!(desk.row(&id).title, "Law");
    }

    #[test]
    fn the_outputs_are_read_for_the_check() {
        let desk = Desk::new();
        let dir = desk.dir(&desk.pack("Recht"));
        fs::write(dir.join("out/guide.md"), "# Übersicht").unwrap();
        let raw = read_outputs(&dir).unwrap();
        assert!(raw.request.contains("prep-request"));
        assert_eq!((raw.guide.as_deref(), raw.exercises), (Some("# Übersicht"), None));
        let guide = |coverage: Option<&str>| Guide { guide: Some("# Übersicht".into()), coverage: coverage.map(Into::into) };
        assert_eq!(read_guide(&dir).unwrap(), guide(None));
        fs::write(dir.join("out/coverage.json"), "{}").unwrap();
        assert_eq!(read_guide(&dir).unwrap(), guide(Some("{}")));
        assert_eq!(read_exercises(&dir).unwrap(), None);
        fs::write(dir.join("out/exercises.json"), "{}").unwrap();
        assert_eq!(read_exercises(&dir).unwrap().as_deref(), Some("{}"));
        fs::create_dir(dir.join("out/result.json")).unwrap();
        assert!(read_outputs(&dir).is_err());
        fs::remove_dir(dir.join("out/result.json")).unwrap();
        fs::remove_file(dir.join("request.json")).unwrap();
        assert!(read_outputs(&dir).unwrap_err().contains("request.json"));
    }

    #[test]
    fn deleting_puts_the_folder_in_the_bin_and_drops_the_row() {
        let desk = Desk::new();
        let (a, b) = (desk.pack("A"), desk.pack("B"));
        let bin = desk.top.join("bin");
        let failed = delete(&desk.conn, &desk.root, &a, |_| Err("no bin on this drive".into()));
        assert!(failed.is_err() && desk.dir(&a).is_dir(), "kept when the bin says no");

        // A goes and B takes its name: deleting A must not take B's folder.
        fs::remove_dir_all(desk.root.join("a")).unwrap();
        fs::rename(desk.root.join("b"), desk.root.join("a")).unwrap();
        delete(&desk.conn, &desk.root, &a, |_| panic!("A has no folder")).unwrap();
        assert!(desk.dir(&b).ends_with("a"));

        delete(&desk.conn, &desk.root, &b, |dir| fs::rename(dir, &bin).map_err(|e| e.to_string())).unwrap();
        assert!(bin.join(PACK_FILE).is_file() && !desk.root.join("a").exists());
        assert_eq!(desk.count(), 0);
        assert!(delete(&desk.conn, &desk.root, &b, |_| Ok(())).is_err());
    }

    fn no_bin(_: &Path) -> Result<(), String> {
        panic!("nothing was copied, so nothing goes to the bin")
    }

    #[test]
    fn the_packs_folder_moves_whole() {
        let desk = Desk::new();
        let (a, _b) = (desk.pack("A"), desk.pack("B"));
        fs::create_dir(desk.root.join("not a pack")).unwrap();
        fs::write(desk.root.join("b").join(PACK_FILE), "{ half").unwrap();
        let to = desk.top.join("new place");
        fs::create_dir(&to).unwrap();
        let moved = move_all(&desk.root, &to, || Ok(()), no_bin).unwrap();
        assert_eq!(moved, Moved { packs: 2, left: vec![] });
        assert_eq!(folders(&to).unwrap(), ["a", "b"]);
        assert_eq!(folders(&desk.root).unwrap(), ["not a pack"]);
        assert!(!rescan(&desk.conn, &to).unwrap(), "same packs, same folder names");
        assert!(pack_dir(&desk.conn, &to, &a).is_ok());
    }

    #[test]
    fn a_move_that_fails_is_undone() {
        let desk = Desk::new();
        let (_a, _b) = (desk.pack("A"), desk.pack("B"));
        let to = desk.top.join("new place");
        fs::create_dir(&to).unwrap();

        let err = move_all(&desk.root, &to, || Err("The disk is full.".into()), no_bin).unwrap_err();
        assert_eq!(err, "The disk is full. Nothing was moved.");
        assert_eq!(folders(&desk.root).unwrap(), ["a", "b"]);
        assert_eq!(folders(&to).unwrap(), Vec::<String>::new());

        // Something is in the way: checked before the first pack moves.
        fs::write(to.join("b"), "a file").unwrap();
        let err = move_all(&desk.root, &to, || panic!("not reached"), no_bin).unwrap_err();
        assert!(err.contains("already something called b"), "{err}");
        assert_eq!(folders(&desk.root).unwrap(), ["a", "b"]);

        let inside = desk.root.join("a").join("work");
        assert!(move_all(&desk.root, &inside, || panic!(), no_bin).unwrap_err().contains("inside"));
        assert!(move_all(&desk.root, &desk.root, || panic!(), no_bin).unwrap_err().contains("already"));
        assert!(move_all(&desk.root, &desk.top.join("nowhere"), || panic!(), no_bin).is_err());
    }

    #[test]
    fn a_first_move_works_before_there_are_packs() {
        let desk = Desk::new();
        let to = desk.top.join("new place");
        fs::create_dir(&to).unwrap();
        assert_eq!(move_all(&desk.root, &to, || Ok(()), no_bin).unwrap().packs, 0);
    }

    /// `PREP_OTHER_DRIVE=D:/ cargo test -- --ignored another_drive_for_real`
    #[test]
    #[ignore = "needs a folder on another drive in PREP_OTHER_DRIVE"]
    fn packs_move_to_another_drive_for_real() {
        let desk = Desk::new();
        let (a, _b) = (desk.pack("A"), desk.pack("B"));
        let other = PathBuf::from(std::env::var_os("PREP_OTHER_DRIVE").expect("PREP_OTHER_DRIVE"));
        let to = other.join(format!("prep-test-{}", Uuid::new_v4()));
        fs::create_dir(&to).unwrap();
        let probe = fs::rename(desk.dir(&a), to.join("probe")).map_err(|e| is_other_drive(&e));
        let before = names(&desk.root.join("a"));

        // Storing the folder fails: the copies go, the originals stay.
        let failed = move_all(&desk.root, &to, || Err("The disk is full.".into()), no_bin);
        let (kept, undone) = (folders(&desk.root).unwrap(), folders(&to).unwrap());

        // It works; B's old copy can't go to the bin and is named.
        let binned = Mutex::new(Vec::new());
        let moved = move_all(&desk.root, &to, || Ok(()), |dir| {
            binned.lock().unwrap().push(dir.to_path_buf());
            if dir.ends_with("b") { Err("no bin".into()) } else { Ok(()) }
        });
        let (there, after) = (folders(&to).unwrap(), names(&to.join("a")));
        let listed = rescan(&desk.conn, &to);
        // Before the checks, so nothing stays on the other drive.
        fs::remove_dir_all(&to).unwrap();

        assert_eq!(probe, Err(true), "PREP_OTHER_DRIVE is not on another drive");
        assert_eq!(failed.unwrap_err(), "The disk is full. Nothing was moved.");
        assert_eq!((kept, undone), (vec!["a".to_string(), "b".into()], vec![]));
        let old_b = desk.root.join("b");
        assert_eq!(moved.unwrap(), Moved { packs: 2, left: vec![old_b.display().to_string()] });
        assert_eq!(*binned.lock().unwrap(), [desk.root.join("a"), old_b]);
        assert_eq!((there, after), (vec!["a".to_string(), "b".into()], before));
        assert_eq!(listed, Ok(false));
    }

    #[test]
    fn a_copy_to_another_drive_has_everything() {
        let desk = Desk::new();
        let dir = desk.dir(&desk.pack("A"));
        fs::create_dir_all(dir.join("work/.history/1")).unwrap();
        fs::write(dir.join("work/.history/1/guide.md"), "old").unwrap();
        let copy = desk.top.join("copy");
        copy_dir(&dir, &copy).unwrap();
        assert_eq!(names(&copy), names(&dir));
        assert_eq!(fs::read(copy.join("work/.history/1/guide.md")).unwrap(), b"old");
        assert!(copy.join("export").is_dir());
        assert!(is_other_drive(&io::Error::from_raw_os_error(if cfg!(windows) { 17 } else { 18 })));
        assert!(!is_other_drive(&io::Error::from_raw_os_error(5)));
    }
}
