//! Exports: the files Prep makes from a pack, in its `export` folder
//! (docs/SPEC.md, Exports). The page suggests a name; which folder it goes
//! to, its ending and what may be in it are decided here.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::packs::{extension, find_file};

const FOLDER: &str = "export";
/// Hidden, so it is never listed.
const PART: &str = ".prep-export.part";
const MAX_NAME: usize = 120;

/// A file name from what the page suggests: letters, digits and a few signs.
pub fn file_name(suggested: &str, kind: &str) -> String {
    let stem: String = suggested
        .chars()
        .map(|c| if c.is_alphanumeric() || " -–—_'’(),&!+.·".contains(c) { c } else { ' ' })
        .take(MAX_NAME)
        .collect();
    let stem = stem.split_whitespace().collect::<Vec<_>>().join(" ");
    let stem = stem.trim_matches(['.', ' ']);
    // Windows takes "CON.pdf" for a device.
    let first = stem.split('.').next().unwrap_or_default().trim().to_ascii_uppercase();
    let numbered = first.len() == 4 && (first.starts_with("COM") || first.starts_with("LPT"));
    let device = numbered || matches!(first.as_str(), "CON" | "PRN" | "AUX" | "NUL");
    match stem {
        "" => format!("Export.{kind}"),
        _ if device => format!("_{stem}.{kind}"),
        _ => format!("{stem}.{kind}"),
    }
}

/// Write an export, replacing the one before. Returns its place in the pack.
pub fn save(dir: &Path, name: &str, bytes: &[u8]) -> Result<String, String> {
    let wanted = dir.join(FOLDER);
    if fs::symlink_metadata(&wanted).is_err() {
        fs::create_dir(&wanted).map_err(|e| format!("Could not make the export folder: {e}"))?;
    }
    // Not through a link to somewhere else.
    let folder = find_file(dir, FOLDER)?.real;
    if !folder.is_dir() {
        return Err("This pack's export folder can't be used.".into());
    }
    let part = folder.join(PART);
    let _ = fs::remove_file(&part);
    let written = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&part)
        .and_then(|mut file| file.write_all(bytes));
    if let Err(e) = written {
        let _ = fs::remove_file(&part);
        return Err(format!("Could not write {name}: {e}"));
    }
    if let Err(e) = fs::rename(&part, folder.join(name)) {
        let _ = fs::remove_file(&part);
        return Err(format!("Could not replace {name}. If it is open in another program, close it there. ({e})"));
    }
    Ok(format!("{FOLDER}/{name}"))
}

/// Where the files the user keeps from a chat go.
const OWN_FOLDER: &str = "files";
/// What Claude may write in a chat: text that nothing runs. FILE_TYPES in
/// src/lib/chat/files.ts.
pub const FILE_TYPES: &[&str] = &["md", "txt", "csv"];
/// Longer than any answer.
const MAX_OWN: usize = 1024 * 1024;

/// The name for a file from a chat, if it can be saved.
pub fn own_name(suggested: &str, text: &str) -> Result<String, String> {
    let path = Path::new(suggested);
    let kind = extension(path);
    if !FILE_TYPES.contains(&kind.as_str()) {
        return Err("Prep only saves Markdown, text and CSV files from a chat.".into());
    }
    if text.trim().is_empty() {
        return Err("This file is empty.".into());
    }
    if text.len() > MAX_OWN {
        return Err("This file is too large.".into());
    }
    Ok(file_name(&path.file_stem().unwrap_or_default().to_string_lossy(), &kind))
}

/// Keep a file in the pack under a name that isn't taken. Returns its place.
pub fn keep(dir: &Path, name: &str, bytes: &[u8]) -> Result<String, String> {
    let wanted = dir.join(OWN_FOLDER);
    if fs::symlink_metadata(&wanted).is_err() {
        fs::create_dir(&wanted).map_err(|e| format!("Could not make the files folder: {e}"))?;
    }
    // Not through a link to somewhere else.
    let found = find_file(dir, OWN_FOLDER)?;
    let link = fs::symlink_metadata(&wanted).map_or(true, |m| m.file_type().is_symlink());
    if link || !found.real.is_dir() {
        return Err("This pack's files folder can't be used.".into());
    }
    let (stem, kind) = name.rsplit_once('.').unwrap_or((name, "txt"));
    for n in 1..1000 {
        let free = if n == 1 { name.to_owned() } else { format!("{stem} ({n}).{kind}") };
        let path = found.real.join(&free);
        // Never over a file that is there.
        let mut file = match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("Could not write {free}: {e}")),
        };
        if let Err(e) = file.write_all(bytes) {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(format!("Could not write {free}: {e}"));
        }
        return Ok(format!("{OWN_FOLDER}/{free}"));
    }
    Err(format!("There are too many files called {name}."))
}

/// An exported web page, to open in the browser. No other page of a pack is:
/// a page can run scripts.
pub fn find_page(dir: &Path, rel: &str) -> Result<PathBuf, String> {
    let refused = || "Prep only opens its own exports in the browser.".to_string();
    let file = find_file(dir, rel)?;
    let folder = find_file(dir, FOLDER)?.real;
    let page = |path: &Path| extension(path) == "html";
    if !file.real.is_file() || file.real.parent() != Some(&*folder) || !page(&file.path) || !page(&file.real) {
        return Err(refused());
    }
    Ok(file.path)
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Dir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("prep-export-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_file_from_a_chat_stays_in_the_pack_and_replaces_nothing() {
        assert_eq!(own_name("Räder.MD", "x").unwrap(), "Räder.md");
        assert_eq!(own_name("con.txt", "x").unwrap(), "_con.txt");
        for (name, safe) in [("../../evil.md", "evil.md"), ("/x/evil.csv", "evil.csv"), ("a:b?.txt", "a b.txt")] {
            let made = own_name(name, "x").unwrap();
            assert!(!made.contains(['/', '\\', ':']) && !made.contains(".."), "{made}");
            if cfg!(unix) || !name.contains(':') {
                assert_eq!(made, safe);
            }
        }
        for name in ["run.exe", "page.html", "x.json", "noext", "a.md.lnk", ""] {
            assert!(own_name(name, "x").is_err(), "{name}");
        }
        assert!(own_name("a.md", " ").is_err() && own_name("a.md", &"x".repeat(MAX_OWN + 1)).is_err());

        let dir = Dir::new();
        assert_eq!(keep(&dir.0, "a.md", b"one").unwrap(), "files/a.md");
        assert_eq!(keep(&dir.0, "a.md", b"two").unwrap(), "files/a (2).md");
        assert_eq!(fs::read(dir.0.join("files/a.md")).unwrap(), b"one");
        #[cfg(unix)]
        {
            let (dir, other) = (Dir::new(), Dir::new());
            std::os::unix::fs::symlink(&other.0, dir.0.join("files")).unwrap();
            assert!(keep(&dir.0, "a.md", b"x").is_err() && !other.0.join("a.md").exists());
        }
    }

    #[test]
    fn a_name_is_only_ever_a_name() {
        assert_eq!(file_name("Versicherungen – Lerndoku", "pdf"), "Versicherungen – Lerndoku.pdf");
        assert_eq!(file_name("Théorie: l’été – Übungen", "html"), "Théorie l’été – Übungen.html");
        assert_eq!(file_name("..\\..\\evil", "pdf"), "evil.pdf");
        assert_eq!(file_name("../a/b", "pdf"), "a b.pdf");
        assert_eq!(file_name("C:\\x\0\n\"<>|?*", "pdf"), "C x.pdf");
        assert_eq!(file_name(" ... ", "json"), "Export.json");
        assert_eq!(file_name("con", "pdf"), "_con.pdf");
        assert_eq!(file_name("Lpt1.x", "pdf"), "_Lpt1.x.pdf");
        assert_eq!(file_name("Comic", "pdf"), "Comic.pdf");
        assert_eq!(file_name(&"ü".repeat(500), "pdf").chars().count(), MAX_NAME + 4);
    }

    #[test]
    fn an_export_replaces_the_one_before_and_leaves_nothing_else() {
        let dir = Dir::new();
        // The folder is made when it is missing.
        assert_eq!(save(&dir.0, "A.html", b"one").unwrap(), "export/A.html");
        assert_eq!(save(&dir.0, "A.html", b"two").unwrap(), "export/A.html");
        assert_eq!(fs::read(dir.0.join("export/A.html")).unwrap(), b"two");
        // One that can't be replaced says so, and the half-done file goes.
        fs::create_dir(dir.0.join("export/B.pdf")).unwrap();
        fs::write(dir.0.join("export/B.pdf/x"), "x").unwrap();
        assert!(save(&dir.0, "B.pdf", b"x").unwrap_err().contains("Could not replace B.pdf"));
        assert_eq!(fs::read_dir(dir.0.join("export")).unwrap().count(), 2);
        // A file where the folder should be.
        let other = Dir::new();
        fs::write(other.0.join("export"), "x").unwrap();
        assert!(save(&other.0, "A.html", b"x").is_err());
    }

    #[test]
    fn only_exported_pages_open_in_the_browser() {
        let dir = Dir::new();
        save(&dir.0, "A.html", b"x").unwrap();
        save(&dir.0, "A.pdf", b"x").unwrap();
        fs::create_dir_all(dir.0.join("export/deep")).unwrap();
        fs::create_dir_all(dir.0.join("work")).unwrap();
        for file in ["work/A.html", "export/deep/A.html", "A.html"] {
            fs::write(dir.0.join(file), "x").unwrap();
        }
        assert_eq!(find_page(&dir.0, "export/A.html").unwrap(), dir.0.join("export").join("A.html"));
        for rel in ["export/A.pdf", "work/A.html", "export/deep/A.html", "A.html", "export/../A.html", "export", "export/B.html"] {
            assert!(find_page(&dir.0, rel).is_err(), "{rel}");
        }
    }
}
