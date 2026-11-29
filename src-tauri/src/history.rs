//! Changing a pack that has been made, and undoing that (docs/SPEC.md,
//! Change…). Before a change, what it can touch is copied to
//! `work/.history/<time>/`, with what was asked for:
//!
//!   change.json, request.json, pack.json, and the files in [`FILES`]
//!
//! As in packs.rs, the caller holds `AppState::packs_lock`.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use rusqlite::Connection;
use serde::{Deserialize, Serialize};

use crate::packs::{self, find_file, js_len, js_trim, now, read_json, read_pack, write_json, Found, LanguageRef, Request};
use crate::packs::{PACK_FILE, REQUEST_FILE};
use crate::runs::{self, Texts};

const FOLDER: &str = "work/.history";
const CHANGE_FILE: &str = "change.json";
/// One being written; it gets its name when it is complete.
const PART: &str = ".part";
/// How many changes can be undone.
const KEPT: usize = 10;

/// What Claude writes. A new start removes all of it: Claude would go by what
/// it finds, and has to read a file before it may write over it.
const FILES: &[&str] = &[
    "out/guide.md",
    "out/exercises.json",
    "out/coverage.json",
    "out/glossary.json",
    "out/result.json",
    "work/objectives.md",
];

/// What the user asked for: `Change` in src/lib/runner/prompts.ts.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Change {
    pub text: String,
    /// What it is for.
    pub guide: bool,
    pub exercises: bool,
    /// The language, or the one for technical terms, is a new one.
    pub language: bool,
    pub terms: bool,
}

/// What a change may replace in request.json.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Languages {
    pub language: LanguageRef,
    pub terms_language: Option<LanguageRef>,
}

/// A change that can be undone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    /// As every time in the database. Its runs were queued then or later.
    pub at: String,
    /// "revise", or "generate" for a new start.
    pub kind: String,
    pub change: Change,
}

/// Is `path` a folder itself, not a link to one?
fn is_dir(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_dir())
}

/// Every complete entry, the oldest first.
fn entries(dir: &Path) -> Vec<PathBuf> {
    let folder = dir.join(FOLDER);
    if !is_dir(&dir.join("work")) || !is_dir(&folder) {
        return Vec::new();
    }
    let Ok(found) = fs::read_dir(folder) else { return Vec::new() };
    let mut all: Vec<PathBuf> = found
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .filter(|e| e.file_name().to_str().is_some_and(|n| n.bytes().all(|b| b.is_ascii_alphanumeric())))
        .map(|e| e.path())
        .filter(|p| p.join(CHANGE_FILE).is_file())
        .collect();
    all.sort();
    all
}

/// The last change, when it can be undone.
pub fn latest(dir: &Path) -> Option<Entry> {
    read_json(entries(dir).last()?, CHANGE_FILE).ok()
}

/// None when it isn't there.
fn read(dir: &Path, rel: &str) -> Result<Option<Vec<u8>>, String> {
    if fs::symlink_metadata(dir.join(rel)).is_err_and(|e| e.kind() == io::ErrorKind::NotFound) {
        return Ok(None);
    }
    packs::read_file(dir, rel).map(Some)
}

/// Make a folder that may be there already. Not through a link.
fn ensure_dir(path: &Path) -> Result<(), String> {
    if !is_dir(path) {
        fs::create_dir(path).map_err(|e| format!("Could not make {}: {e}", path.display()))?;
    }
    Ok(())
}

fn write(dir: &Path, rel: &str, bytes: &[u8]) -> Result<(), String> {
    let path = dir.join(rel);
    let parent = path.parent().ok_or("That is not a file in this pack.")?;
    ensure_dir(parent)?;
    let part = parent.join(PART);
    fs::write(&part, bytes)
        .and_then(|()| fs::rename(&part, &path))
        .map_err(|e| {
            let _ = fs::remove_file(&part);
            format!("Could not write {rel}: {e}")
        })
}

fn remove(dir: &Path, rel: &str) -> Result<(), String> {
    match fs::remove_file(dir.join(rel)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(format!("Could not remove {rel}: {e}")),
        _ => Ok(()),
    }
}

/// Keep the pack at `dir` as it is. Returns the new entry's folder.
fn save(dir: &Path, entry: &Entry) -> Result<PathBuf, String> {
    ensure_dir(&dir.join("work"))?;
    let folder = dir.join(FOLDER);
    ensure_dir(&folder)?;
    let part = folder.join(PART);
    if is_dir(&part) {
        fs::remove_dir_all(&part).map_err(|e| format!("Could not remove {}: {e}", part.display()))?;
    }
    ensure_dir(&part)?;
    for rel in [REQUEST_FILE, PACK_FILE].iter().chain(FILES) {
        if let Some(bytes) = read(dir, rel)? {
            write(&part, rel, &bytes)?;
        }
    }
    write_json(&part.join(CHANGE_FILE), entry)?;
    // "2026-11-29T17:05:00Z" → "20261129T170500Z": sorts by time.
    let name: String = entry.at.chars().filter(char::is_ascii_alphanumeric).collect();
    let done = folder.join(name);
    if done.exists() {
        return Err("This pack was changed a moment ago. Try again.".into());
    }
    fs::rename(&part, &done).map_err(|e| format!("Could not keep the pack as it is now: {e}"))?;
    Ok(done)
}

/// Put back what `save` kept in `from`.
fn restore(conn: &Mutex<Connection>, root: &Path, id: &str, from: &Path) -> Result<(), String> {
    let dir = packs::pack_dir(conn, root, id)?;
    let req: Request = read_json(from, REQUEST_FILE)?;
    let Found::Pack(before) = read_pack(from) else {
        return Err("What was kept before the change can't be read.".into());
    };
    // All of it before anything is replaced. Cut off after that, it can be
    // done again: the entry is still there.
    let files = FILES.iter().map(|rel| Ok((*rel, read(from, rel)?))).collect::<Result<Vec<_>, String>>()?;
    // Refuses a request that isn't right.
    packs::write_request(conn, root, id, req)?;
    for (rel, bytes) in files {
        match bytes {
            Some(bytes) => write(&dir, rel, &bytes)?,
            None => remove(&dir, rel)?,
        }
    }
    packs::update(conn, root, id, |pack| {
        pack.status = before.status;
        pack.checks = before.checks;
        // Claude remembers the pack as it was changed.
        pack.session_id = None;
        Ok(())
    })
}

/// Queue a run that changes a pack that has been made: `kind` is "revise", or
/// "generate" for a new start. Returns the run's id.
#[allow(clippy::too_many_arguments)]
pub fn change(
    conn: &Mutex<Connection>,
    root: &Path,
    logs: &Path,
    id: &str,
    kind: &str,
    mut change: Change,
    languages: Option<Languages>,
    texts: &Texts,
) -> Result<String, String> {
    if kind != runs::REVISE && kind != runs::GENERATE {
        return Err("Prep doesn't know that kind of change.".into());
    }
    change.text = js_trim(&change.text).to_owned();
    if js_len(&change.text) > packs::MAX_WISHES {
        return Err(format!("That is too long ({} characters at most).", packs::MAX_WISHES));
    }
    runs::may_add(conn, root, id, kind, texts)?;
    let dir = packs::pack_dir(conn, root, id)?;
    match read_pack(&dir) {
        Found::Pack(pack) if pack.status != packs::NEW => {}
        _ => return Err("This pack hasn't been made yet.".into()),
    }
    let mut req: Request = read_json(&dir, REQUEST_FILE)?;
    if let Some(l) = languages {
        req.language = l.language;
        req.terms_language = l.terms_language;
    }

    let kept = save(&dir, &Entry { at: now(conn)?, kind: kind.into(), change })?;
    let queued = (|| {
        // Also without new languages: a request that can't be written could
        // not be put back either.
        packs::write_request(conn, root, id, req)?;
        if kind == runs::GENERATE {
            FILES.iter().try_for_each(|rel| remove(&dir, rel))?;
            // Going on must not mean going on with the old pack.
            packs::update(conn, root, id, |pack| {
                pack.session_id = None;
                Ok(())
            })?;
        }
        runs::add(conn, root, logs, id, kind, texts)
    })();
    if queued.is_err() {
        restore(conn, root, id, &kept)?;
        forget(&kept);
        return queued;
    }
    let all = entries(&dir);
    all.iter().take(all.len().saturating_sub(KEPT)).for_each(|old| forget(old));
    queued
}

/// Only clutter when it stays.
fn forget(entry: &Path) {
    if let Err(e) = fs::remove_dir_all(entry) {
        eprintln!("Could not remove {}: {e}", entry.display());
    }
}

/// Put the pack back as it was before its last change, which `at` names: the
/// user was asked about that one.
pub fn undo(conn: &Mutex<Connection>, root: &Path, id: &str, at: &str) -> Result<(), String> {
    runs::refuse_while_active(conn, id)?;
    let dir = packs::pack_dir(conn, root, id)?;
    let all = entries(&dir);
    let last = all.last().ok_or("There is no change to undo.")?;
    let entry: Entry = read_json(last, CHANGE_FILE)?;
    if entry.at != at {
        return Err("This pack was changed again. Look at it first.".into());
    }
    // Checked to be there, and no link out of the pack.
    let from = find_file(&dir, &format!("{FOLDER}/{}", last.file_name().and_then(|n| n.to_str()).unwrap_or_default()))?;
    restore(conn, root, id, &from.real)?;
    runs::mark_undone(conn, id, &entry.at)?;
    forget(last);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::packs::tests::with_pack;
    use crate::progress::Numbers;

    const SESSION: &str = "4d723402-db5e-4899-9a97-77f52d9828df";

    fn texts() -> Texts {
        Texts { prompt: "p".into(), continue_prompt: "c".into(), append_system_prompt: "s".into() }
    }

    fn wish(text: &str) -> Change {
        Change { text: text.into(), guide: true, ..Change::default() }
    }

    fn english() -> Option<Languages> {
        let code = |c: &str| LanguageRef { code: c.into(), name: c.into() };
        Some(Languages { language: code("en-GB"), terms_language: None })
    }

    struct Made<'a> {
        conn: &'a Mutex<Connection>,
        root: &'a Path,
        logs: PathBuf,
        id: &'a str,
        dir: PathBuf,
    }

    impl Made<'_> {
        fn change(&self, kind: &str, wish: Change, languages: Option<Languages>) -> Result<String, String> {
            change(self.conn, self.root, &self.logs, self.id, kind, wish, languages, &texts())
        }

        fn file(&self, rel: &str) -> Option<String> {
            fs::read_to_string(self.dir.join(rel)).ok()
        }

        fn pack(&self) -> packs::PackFile {
            match read_pack(&self.dir) {
                Found::Pack(pack) => pack,
                _ => panic!("no pack.json"),
            }
        }

        /// Run `id` is over, and changes are a second apart.
        fn end(&self, run: &str, status: &str) {
            runs::end(self.conn, run, status, None, None, &Numbers::default()).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(1100));
        }

        fn undo(&self) -> Result<(), String> {
            let at = latest(&self.dir).map(|e| e.at).unwrap_or_default();
            undo(self.conn, self.root, self.id, &at)
        }

        fn status(&self, run: &str) -> String {
            self.conn.lock().unwrap().query_row("SELECT status FROM runs WHERE id = ?1", [run], |r| r.get(0)).unwrap()
        }
    }

    /// A pack that has been made and checked.
    fn with_made(test: impl FnOnce(Made)) {
        with_pack(|conn, root, id| {
            let dir = packs::pack_dir(conn, root, id).unwrap();
            fs::write(dir.join("out/guide.md"), "# Eins").unwrap();
            fs::write(dir.join("out/exercises.json"), "{}").unwrap();
            fs::write(dir.join("work/objectives.md"), "LZ1").unwrap();
            packs::update(conn, root, id, |pack| {
                pack.status = packs::REVIEW.into();
                pack.checks = serde_json::json!({ "errors": ["e"] });
                pack.session_id = Some(SESSION.into());
                Ok(())
            })
            .unwrap();
            test(Made { conn, root, logs: root.parent().unwrap().join("runs"), id, dir });
        });
    }

    #[test]
    fn a_change_can_be_undone_completely() {
        with_made(|made| {
            let run = made.change(runs::REVISE, wish("  kürzer\n"), english()).unwrap();
            let entry = latest(&made.dir).unwrap();
            assert_eq!((entry.kind.as_str(), &entry.change), ("revise", &wish("kürzer")));
            assert_eq!(made.pack().language, "en-GB");
            assert!(made.file("request.json").unwrap().contains("en-GB"));
            assert_eq!(made.pack().session_id.as_deref(), Some(SESSION), "a revise goes on in it");
            // Nothing of it shows among the pack's files.
            assert!(packs::list_files(&made.dir).unwrap().iter().all(|f| !f.path.contains(".history")));

            assert!(made.undo().unwrap_err().contains("already"), "not while it is queued");
            // Claude changed, removed and added files, and the check was happy.
            fs::write(made.dir.join("out/guide.md"), "# One").unwrap();
            fs::remove_file(made.dir.join("out/exercises.json")).unwrap();
            fs::write(made.dir.join("out/glossary.json"), "{}").unwrap();
            // The user cleaned up: no reason not to undo.
            fs::remove_file(made.dir.join("sources/a.txt")).unwrap();
            packs::update(made.conn, made.root, made.id, |pack| {
                pack.status = packs::READY.into();
                Ok(())
            })
            .unwrap();
            made.end(&run, "done");

            assert!(undo(made.conn, made.root, made.id, "2020-01-01T00:00:00Z").is_err(), "another one than asked about");
            made.undo().unwrap();
            assert_eq!(made.file("out/guide.md").as_deref(), Some("# Eins"));
            assert_eq!(made.file("out/exercises.json").as_deref(), Some("{}"));
            assert_eq!(made.file("out/glossary.json"), None);
            let pack = made.pack();
            assert_eq!((pack.language.as_str(), pack.status.as_str()), ("de-CH", packs::REVIEW));
            assert_eq!(pack.terms_language.as_deref(), Some("en-GB"));
            assert_eq!(pack.checks, serde_json::json!({ "errors": ["e"] }));
            assert_eq!(pack.session_id, None, "Claude remembers the other version");
            assert_eq!(made.status(&run), "undone");
            assert_eq!(latest(&made.dir), None);
            assert!(made.undo().is_err());
            assert!(!packs::rescan(made.conn, made.root).unwrap(), "the list is in step");
        });
    }

    #[test]
    fn a_new_start_begins_with_nothing_and_can_be_undone() {
        with_made(|made| {
            let run = made.change(runs::GENERATE, Change::default(), None).unwrap();
            assert_eq!((made.file("out/guide.md"), made.file("work/objectives.md")), (None, None));
            let pack = made.pack();
            // Still a pack that has been made: cancelling can't throw it away.
            assert_eq!((pack.status.as_str(), pack.session_id), (packs::REVIEW, None));
            assert!(runs::cancel_unmade(made.conn, made.id).is_err());
            made.end(&run, runs::FAILED);
            made.undo().unwrap();
            assert_eq!(made.file("out/guide.md").as_deref(), Some("# Eins"));
            assert_eq!(made.file("work/objectives.md").as_deref(), Some("LZ1"));
            assert_eq!(made.status(&run), "undone");
        });
    }

    #[test]
    fn changes_are_undone_one_by_one_and_only_their_runs() {
        with_made(|made| {
            let first = made.change(runs::REVISE, wish("a"), None).unwrap();
            fs::write(made.dir.join("out/guide.md"), "# Zwei").unwrap();
            made.end(&first, "done");
            let second = made.change(runs::REVISE, wish("b"), None).unwrap();
            made.end(&second, runs::CANCELLED);
            made.undo().unwrap();
            assert_eq!(made.file("out/guide.md").as_deref(), Some("# Zwei"));
            assert_eq!((made.status(&first), made.status(&second)), ("done".into(), "undone".into()));
            assert_eq!(latest(&made.dir).unwrap().change, wish("a"));
            made.undo().unwrap();
            assert_eq!(made.file("out/guide.md").as_deref(), Some("# Eins"));
            assert_eq!(made.status(&first), "undone");
        });
    }

    #[test]
    fn a_change_that_cannot_start_changes_nothing() {
        with_made(|made| {
            let untouched = |why: &str| {
                assert_eq!(made.file("out/guide.md").as_deref(), Some("# Eins"), "{why}");
                assert_eq!((made.pack().language.as_str(), latest(&made.dir)), ("de-CH", None), "{why}");
            };
            assert!(made.change("repair", wish("a"), None).is_err());
            assert!(made.change(runs::REVISE, wish(&"x".repeat(5000)), None).is_err());
            let bad = LanguageRef { code: "../x".into(), name: "x".into() };
            assert!(made.change(runs::GENERATE, wish("a"), Some(Languages { language: bad, terms_language: None })).is_err());
            untouched("refused");

            // The run's texts can't be written: the files are back already.
            fs::write(&made.logs, "in the way").unwrap();
            assert!(made.change(runs::GENERATE, wish("a"), english()).is_err());
            untouched("undone by itself");
            fs::remove_file(&made.logs).unwrap();

            made.change(runs::REVISE, wish("a"), None).unwrap();
            assert!(made.change(runs::REVISE, wish("b"), None).unwrap_err().contains("already"));
            assert_eq!(entries(&made.dir).len(), 1);
        });
        with_pack(|conn, root, id| {
            let logs = root.parent().unwrap().join("runs");
            let new = change(conn, root, &logs, id, runs::REVISE, wish("a"), None, &texts());
            assert!(new.unwrap_err().contains("made"));
        });
    }

    #[test]
    fn only_the_latest_changes_are_kept() {
        with_made(|made| {
            for n in 10..10 + KEPT + 3 {
                let at = format!("2026-11-29T10:{n}:00Z");
                save(&made.dir, &Entry { at, kind: runs::REVISE.into(), change: wish("old") }).unwrap();
            }
            made.change(runs::REVISE, wish("new"), None).unwrap();
            let all = entries(&made.dir);
            assert_eq!((all.len(), latest(&made.dir).unwrap().change), (KEPT, wish("new")));
        });
    }

    #[test]
    fn a_history_that_was_tampered_with_is_refused() {
        with_made(|made| {
            let run = made.change(runs::REVISE, wish("a"), None).unwrap();
            made.end(&run, "done");
            fs::write(made.dir.join("out/guide.md"), "# Zwei").unwrap();
            let entry = entries(&made.dir).pop().unwrap();
            let req = fs::read_to_string(entry.join(REQUEST_FILE)).unwrap();
            fs::write(entry.join(REQUEST_FILE), req.replace("\"de-CH\"", "\"../x\"")).unwrap();
            assert!(made.undo().is_err());
            assert_eq!(made.file("out/guide.md").as_deref(), Some("# Zwei"));
        });
    }
}
