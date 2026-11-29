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
