//! Folders picked for New pack, and folders and ZIP files dropped on it: what is in them, as a list the
//! user chooses from. The page gets ids and places to show, and names files
//! by those ids only. Nothing is unpacked before it was chosen.
//!
//! A ZIP can come from anyone, so it is read with the checks of share.rs.
//! Links are never followed, also not in folders.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufReader, Read};
use std::path::{Path, PathBuf};

use serde::Serialize;
use uuid::Uuid;
use zip::ZipArchive;

use crate::materials::{self, Material};
use crate::packs::{extension, MAX_DEPTH, MAX_FILES, MAX_READ};
use crate::share;

/// What the chosen files of ZIPs may unpack to together.
const MAX_UNPACKED: u64 = 1024 * 1024 * 1024;

#[derive(Debug, Clone)]
enum From {
    /// A file in a dropped folder, and that folder.
    Folder(PathBuf, PathBuf),
    /// A ZIP, and the place and name of the file in it.
    Zip(PathBuf, usize, String),
}

#[derive(Debug, Clone, Serialize)]
pub struct Entry {
    pub id: u64,
    /// The folder or ZIP and the folders in it, to group by.
    pub folder: String,
    pub name: String,
    pub size: u64,
    /// Why it can't be used.
    pub problem: Option<String>,
    #[serde(skip)]
    from: From,
}

/// What was dropped last.
#[derive(Debug, Default)]
pub struct Tree {
    entries: Vec<Entry>,
    last_id: u64,
}

pub fn is_tree(path: &Path) -> bool {
    path.is_dir() || extension(path) == "zip"
}

fn name_of(path: &Path) -> String {
    path.file_name().unwrap_or(path.as_os_str()).to_string_lossy().into_owned()
}

fn entry(folder: String, name: String, size: u64, from: From) -> Entry {
    let problem = materials::check(&extension(Path::new(&name)), size).err();
    Entry { id: 0, folder, name, size, problem, from }
}

/// The files in a folder. Says whether some were left out because of a limit.
fn look_in_folder(root: &Path, found: &mut Vec<Entry>) -> Result<bool, String> {
    let mut cut = false;
    let mut todo = vec![(root.to_path_buf(), name_of(root), 0)];
    while let Some((dir, shown, depth)) = todo.pop() {
        let Ok(list) = fs::read_dir(&dir) else {
            if depth == 0 {
                return Err("can't be opened.".into());
            }
            cut = true;
            continue;
        };
        let mut list: Vec<_> = list.flatten().collect();
        list.sort_by_key(|e| e.file_name());
        for item in list {
            let name = item.file_name().to_string_lossy().into_owned();
            // Of the item itself: a link is neither, so it isn't followed.
            let Ok(kind) = item.file_type() else { continue };
            if name.starts_with('.') || kind.is_symlink() {
                continue;
            }
            if kind.is_dir() {
                if depth + 1 < MAX_DEPTH {
                    todo.push((item.path(), format!("{shown}/{name}"), depth + 1));
                } else {
                    cut = true;
                }
            } else if kind.is_file() {
                if found.len() >= MAX_FILES {
                    return Ok(true);
                }
                let size = item.metadata().map_or(0, |m| m.len());
                found.push(entry(shown.clone(), name, size, From::Folder(item.path(), root.into())));
            }
        }
    }
    Ok(cut)
}

fn open_zip(path: &Path) -> Result<ZipArchive<BufReader<File>>, String> {
    let file = File::open(path).map_err(|_| "can't be opened.")?;
    let zip = ZipArchive::new(BufReader::new(file)).map_err(|_| "is damaged, or not a ZIP file.")?;
    if zip.len() > MAX_FILES {
        return Err(format!("has too many files ({MAX_FILES} at most)."));
    }
    Ok(zip)
}

/// Some programs, such as Windows' tar, begin each name with "./": the ZIP
/// itself. Only that one goes; all that is left is checked as ever.
fn without_dot(name: &str) -> &str {
    name.strip_prefix("./").unwrap_or(name)
}

/// The files in a ZIP. Only its list is read.
fn look_in_zip(path: &Path, found: &mut Vec<Entry>) -> Result<bool, String> {
    let mut zip = open_zip(path)?;
    let shown = name_of(path);
    let mut seen = HashSet::new();
    for i in 0..zip.len() {
        // Also works for encrypted ones: nothing is decrypted.
        let part = zip.by_index_raw(i).map_err(|_| "is damaged.")?;
        let Ok(raw) = part.name().map(|n| n.into_owned()) else { return Err("has a file name that can't be read.".into()) };
        let full = without_dot(&raw).to_owned();
        let hidden = full.split('/').any(|p| p.starts_with('.') && p != "." && p != "..") || full.starts_with("__MACOSX/");
        if part.is_dir() || hidden {
            continue;
        }
        if found.len() >= MAX_FILES {
            return Ok(true);
        }
        let (folder, name) = match full.rsplit_once('/') {
            Some((folder, name)) => (format!("{shown}/{folder}"), name.to_owned()),
            None => (shown.clone(), full.clone()),
        };
        let kind = part.unix_mode().unwrap_or(0) & 0o170_000;
        let problem = if share::check_name(&full).is_err() {
            Some("has a name that can't be used.")
        } else if part.is_symlink() || (kind != 0 && kind != 0o100_000) {
            Some("is a link, not a file.")
        } else if !seen.insert(full.to_lowercase()) {
            Some("is in the ZIP twice.")
        } else if part.encrypted() {
            Some("needs a password. Unpack the ZIP yourself and drop the folder.")
        } else if extension(Path::new(&full)) == "zip" {
            Some("is a ZIP in a ZIP. Unpack it yourself and drop it.")
        } else {
            None
        };
        let mut new = entry(folder, name, part.size(), From::Zip(path.into(), i, raw));
        if let Some(problem) = problem {
            new.problem = Some(problem.into());
        }
        // Only shown, but without anything that could turn the text round.
        for text in [&mut new.folder, &mut new.name] {
            *text = text.chars().filter(|c| !c.is_control() && !"\u{200e}\u{200f}\u{202a}\u{202b}\u{202c}\u{202d}\u{202e}\u{2066}\u{2067}\u{2068}\u{2069}".contains(*c)).take(300).collect();
        }
        found.push(new);
    }
    Ok(false)
}

/// Unpack one file of a ZIP into a new folder in `dir`. At most `left` bytes.
fn unpack(zip: &Path, index: usize, name: &str, dir: &Path, left: &mut u64) -> Result<PathBuf, String> {
    let plain = without_dot(name);
    share::check_name(plain)?;
    let mut archive = open_zip(zip)?;
    let mut part = archive.by_index(index).map_err(|_| "can't be unpacked.")?;
    // The ZIP can be another one by now.
    if part.name().map(|n| n.into_owned()).ok().as_deref() != Some(name) || part.is_symlink() {
        return Err("isn't in the ZIP any more. Drop it again.".into());
    }
    let folder = dir.join(Uuid::new_v4().to_string());
    let path = folder.join(plain.rsplit('/').next().unwrap_or(plain));
    let limit = MAX_READ.min(*left);
    let unpacked = (|| {
        fs::create_dir_all(&folder)?;
        let mut file = File::create_new(&path)?;
        // Counted as it comes out: the size a ZIP states can be wrong.
        io::copy(&mut (&mut part).take(limit + 1), &mut file)
    })();
    let problem = match unpacked {
        Ok(size) if size <= limit => {
            *left -= size;
            return Ok(path);
        }
        Ok(_) => "is too large when unpacked.".to_string(),
        Err(e) if e.kind() == io::ErrorKind::StorageFull => "could not be unpacked: the disk is full.".into(),
        Err(_) => "is damaged and can't be unpacked.".into(),
    };
    let _ = fs::remove_dir_all(&folder);
    Err(problem)
}

/// Look into dropped folders and ZIPs. Reads a lot, so not on the main thread.
pub fn look(paths: &[PathBuf]) -> (Vec<Entry>, Vec<String>) {
    let (mut found, mut problems) = (Vec::new(), Vec::new());
    for path in paths {
        let before = found.len();
        // A dropped link to a folder is one the user chose.
        let looked = if path.is_dir() { look_in_folder(path, &mut found) } else { look_in_zip(path, &mut found) };
        match looked {
            Ok(true) => problems.push(format!(
                "{} has too much in it. Only part of it is shown ({MAX_FILES} files and {MAX_DEPTH} levels at most).",
                name_of(path)
            )),
            Ok(false) if found.len() == before => problems.push(format!("{} has no files in it.", name_of(path))),
            Ok(false) => {}
            Err(e) => {
                found.truncate(before);
                problems.push(format!("{} {e}", name_of(path)));
            }
        }
    }
    (found, problems)
}

impl Tree {
    /// Put what was found in place of what was there. Returns it with its ids,
    /// which are never used again.
    pub fn set(&mut self, mut found: Vec<Entry>) -> Vec<Entry> {
        for entry in &mut found {
            self.last_id += 1;
            entry.id = self.last_id;
        }
        self.entries = found;
        self.entries.clone()
    }

    /// The entries with these ids, each once, if all can be used.
    pub fn choose(&self, ids: &[u64]) -> Result<Vec<Entry>, String> {
        let mut seen = HashSet::new();
        ids.iter()
            .map(|id| self.entries.iter().find(|e| e.id == *id && e.problem.is_none()).filter(|_| seen.insert(*id)).cloned())
            .collect::<Option<_>>()
            .ok_or_else(|| "One of these files can't be added any more. Add the folder or ZIP again.".into())
    }
}

/// Look at chosen files as materials. Those of a ZIP are unpacked into `dir`,
/// and gone from there once they are out of the list.
pub fn materials_from(chosen: Vec<Entry>, dir: &Path) -> (Vec<Material>, Vec<String>) {
    materials_within(chosen, dir, MAX_UNPACKED)
}

fn materials_within(chosen: Vec<Entry>, dir: &Path, mut left: u64) -> (Vec<Material>, Vec<String>) {
    let (mut files, mut problems) = (Vec::new(), Vec::new());
    for Entry { name, from, .. } in chosen {
        let (found, wrong) = match from {
            From::Folder(path, root) => {
                // It, or a folder above it, can be a link by now.
                let inside = || Some(path.canonicalize().ok()?.starts_with(root.canonicalize().ok()?));
                if inside() == Some(true) {
                    materials::look(vec![path])
                } else {
                    (Vec::new(), vec![format!("{name} isn't there any more. Add the folder again.")])
                }
            }
            From::Zip(zip, index, full) => match unpack(&zip, index, &full, dir, &mut left) {
                Ok(path) => materials::look_own(path),
                Err(e) => (Vec::new(), vec![format!("{name} {e}")]),
            },
        };
        files.extend(found);
        problems.extend(wrong);
    }
    (files, problems)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::materials::Materials;
    use std::io::{Cursor, Write};
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    struct Dir(PathBuf);

    impl Dir {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("prep-tree-{}", Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }

        fn file(&self, name: &str, data: &[u8]) -> PathBuf {
            let path = self.0.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, data).unwrap();
            path
        }

        fn zip(&self, files: &[(&str, &[u8])]) -> PathBuf {
            let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
            for (name, data) in files {
                zip.start_file(*name, SimpleFileOptions::default()).unwrap();
                zip.write_all(data).unwrap();
            }
            self.file("course.zip", &zip.finish().unwrap().into_inner())
        }
    }

    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn shown(found: &[Entry]) -> Vec<String> {
        let mut all: Vec<String> =
            found.iter().map(|e| format!("{}/{}{}", e.folder, e.name, if e.problem.is_some() { " !" } else { "" })).collect();
        all.sort();
        all
    }

    #[test]
    fn a_folder_is_listed_with_what_cant_be_used() {
        let d = Dir::new();
        for (name, data) in [("k/a.pdf", "%PDF"), ("k/1/b.txt", "b"), ("k/1/c.exe", "x"), ("k/empty.md", ""), ("k/.git/x.txt", "x"), ("k/.x.txt", "x")] {
            d.file(name, data.as_bytes());
        }
        let (found, problems) = look(&[d.0.join("k")]);
        assert_eq!(shown(&found), ["k/1/b.txt", "k/1/c.exe !", "k/a.pdf", "k/empty.md !"]);
        assert!(problems.is_empty());
        let mut tree = Tree::default();
        let found = tree.set(found);
        let json = serde_json::to_string(&found).unwrap();
        assert!(!json.contains("prep-tree"), "the page gets no path: {json}");

        let good: Vec<u64> = found.iter().filter(|e| e.problem.is_none()).map(|e| e.id).collect();
        let bad = found.iter().find(|e| e.problem.is_some()).unwrap().id;
        assert!(tree.choose(&[bad]).is_err() && tree.choose(&[good[0], good[0]]).is_err() && tree.choose(&[999]).is_err());
        let (files, problems) = materials_from(tree.choose(&good).unwrap(), &d.0.join("own"));
        assert_eq!((files.len(), problems.len()), (2, 0));
        // Old ids name nothing after another drop.
        tree.set(look(&[d.0.join("k/1")]).0);
        assert!(tree.choose(&good).is_err());
    }

    #[test]
    fn limits_of_a_folder_are_said() {
        let d = Dir::new();
        let deep = (0..MAX_DEPTH + 1).map(|n| n.to_string()).collect::<Vec<_>>().join("/");
        d.file(&format!("k/{deep}/x.txt"), b"x");
        d.file("k/a.txt", b"a");
        let (found, problems) = look(&[d.0.join("k")]);
        assert_eq!((shown(&found), problems.len()), (vec!["k/a.txt".to_string()], 1));
        fs::create_dir(d.0.join("none")).unwrap();
        assert!(look(&[d.0.join("none")]).1[0].ends_with("has no files in it."));
        assert!(is_tree(&d.0) && is_tree(Path::new("x.ZIP")) && !is_tree(Path::new("x.pdf")));
    }

    #[cfg(unix)]
    #[test]
    fn links_in_a_folder_are_not_followed() {
        let d = Dir::new();
        let secret = d.file("secret/s.txt", b"secret");
        d.file("k/sub/a.txt", b"a");
        std::os::unix::fs::symlink(&secret, d.0.join("k/link.txt")).unwrap();
        std::os::unix::fs::symlink(d.0.join("secret"), d.0.join("k/dir")).unwrap();
        let (found, _) = look(&[d.0.join("k")]);
        assert_eq!(shown(&found), ["k/sub/a.txt"]);
        // Made into one after it was shown.
        fs::rename(d.0.join("k/sub"), d.0.join("k/old")).unwrap();
        std::os::unix::fs::symlink(d.0.join("secret"), d.0.join("k/sub")).unwrap();
        d.file("secret/a.txt", b"other");
        assert!(materials_from(found, &d.0).0.is_empty());
    }

    #[test]
    fn chosen_files_of_a_zip_are_unpacked_and_cleaned_up() {
        let d = Dir::new();
        let zip = d.zip(&[("w1/Räder.txt", "Räder".as_bytes()), ("w2/Räder.txt", b"other"), ("x.exe", b"x"), ("__MACOSX/a.txt", b"x"), (".h/a.txt", b"x")]);
        let own = d.0.join("own");
        let (found, _) = look(&[zip]);
        assert_eq!(shown(&found), ["course.zip/w1/Räder.txt", "course.zip/w2/Räder.txt", "course.zip/x.exe !"]);
        assert!(!own.exists(), "nothing is unpacked yet");
        let good = found.into_iter().filter(|e| e.problem.is_none()).collect();
        let (files, problems) = materials_from(good, &own);
        assert!(problems.is_empty());
        // The name stays, also when two are the same.
        assert!(files.iter().all(|f| f.name == "Räder.txt"));
        let mut list = Materials::default();
        assert!(list.add(files).is_empty());
        assert_eq!(fs::read_dir(&own).unwrap().count(), 2);
        for file in list.list() {
            list.remove(file.id);
        }
        assert_eq!(fs::read_dir(&own).unwrap().count(), 0);
    }

    #[test]
    fn names_that_begin_with_a_dot_folder_work_and_stay_checked() {
        let d = Dir::new();
        let zip = d.zip(&[("./a.txt", b"a"), ("./w1/b.txt", b"b"), ("./../evil.txt", b"x"), ("././c.txt", b"x"), ("./a.TXT", b"x")]);
        let (found, _) = look(&[zip]);
        let usable: Vec<Entry> = found.into_iter().filter(|e| e.problem.is_none()).collect();
        assert_eq!(shown(&usable), ["course.zip/a.txt", "course.zip/w1/b.txt"]);
        assert_eq!(materials_from(usable, &d.0.join("own")).0.len(), 2);
    }

    #[test]
    fn nothing_unsafe_in_a_zip_can_be_chosen() {
        let d = Dir::new();
        let names = ["../evil.txt", "/evil.txt", "C:/evil.txt", "a\\..\\evil.txt", "nul.txt", "x.txt:s.txt", "a/../../evil.txt", "in.zip", "same.txt", "SAME.txt"];
        let mut files: Vec<(&str, &[u8])> = names.iter().map(|n| (*n, &b"x"[..])).collect();
        files.push(("good\u{202e}.txt", b"x"));
        let path = d.zip(&files);
        let mut zip = ZipWriter::new_append(Cursor::new(fs::read(&path).unwrap())).unwrap();
        zip.add_symlink("link.txt", "../../secret.txt", SimpleFileOptions::default()).unwrap();
        fs::write(&path, zip.finish().unwrap().into_inner()).unwrap();
        let (found, _) = look(&[path]);
        assert_eq!(found.len(), 12);
        let usable: Vec<&str> = found.iter().filter(|e| e.problem.is_none()).map(|e| e.name.as_str()).collect();
        assert_eq!(usable, ["same.txt", "good.txt"]);
        // Even when one were chosen all the same.
        let (files, problems) = materials_from(found.into_iter().filter(|e| e.name.contains("evil")).collect(), &d.0.join("own"));
        assert!(files.is_empty() && problems.len() == 5, "{problems:?}");
        assert!(!d.0.join("evil.txt").exists() && !d.0.parent().unwrap().join("evil.txt").exists());
    }

    #[test]
    fn bombs_damaged_and_changed_zips_are_refused() {
        let d = Dir::new();
        let own = d.0.join("own");
        let path = d.zip(&[("a.txt", &vec![b'x'; 5000]), ("b.txt", &vec![b'x'; 5000])]);
        let (found, _) = look(std::slice::from_ref(&path));
        let (files, problems) = materials_within(found.clone(), &own, 6000);
        assert_eq!(files.len(), 1);
        assert!(problems[0].contains("too large"), "{problems:?}");
        assert_eq!(fs::read_dir(&own).unwrap().count(), 1, "nothing half unpacked stays");

        d.zip(&[("other.txt", b"x")]);
        let (files, problems) = materials_from(found, &own);
        assert!(files.is_empty() && problems.len() == 2);
        let names: Vec<String> = (0..=MAX_FILES).map(|n| format!("{n}.txt")).collect();
        let many: Vec<(&str, &[u8])> = names.iter().map(|n| (n.as_str(), &b"x"[..])).collect();
        assert!(look(&[d.zip(&many)]).1[0].contains("too many files"));
        let broken = d.file("course.zip", b"no zip");
        assert!(look(&[broken]).1[0].contains("not a ZIP"));
    }
}
