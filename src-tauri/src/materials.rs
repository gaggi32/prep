//! The files picked, dropped or pasted for a new pack, until it is made.
//!
//! Their paths come from the native dialog or from a drop and stay here. The
//! page gets an id, the name and what it needs to guess a title and a
//! language, and names files by that id only. Pasted files come from the page
//! itself, as bytes and a name: a copied picture has no path. They are kept
//! in the app's cache folder until the pack is made.

use std::fs;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::extract::extract;
use crate::packs::{extension, Import, NewSource, MAX_READ, MAX_SOURCES};
use crate::share;

/// What a pack can be made from. Claude reads all of them itself except Word
/// and PowerPoint, which go in as text (extract.rs).
pub const TYPES: &[&str] = &["pdf", "png", "jpg", "jpeg", "txt", "md", "docx", "pptx"];

/// How much of a file's text the page gets to guess its language from.
const SAMPLE_CHARS: usize = 4000;

#[derive(Debug, Clone, Serialize)]
pub struct Material {
    pub id: u64,
    pub name: String,
    /// The extension in lower case, one of [`TYPES`].
    pub kind: String,
    pub size: u64,
    /// A presentation's slides. The page counts a PDF's pages itself.
    pub pages: Option<usize>,
    /// The start of its text; empty for PDFs and pictures.
    pub sample: String,
    #[serde(skip)]
    path: PathBuf,
    /// The file is our own copy, gone when it is out of the list.
    #[serde(skip)]
    pasted: bool,
}

impl Material {
    fn forget(&self) {
        if self.pasted {
            let _ = fs::remove_file(&self.path);
            // Its folder too, unless there is another file in it.
            let _ = self.path.parent().map(fs::remove_dir);
        }
    }
}

#[derive(Default)]
pub struct Materials {
    files: Vec<Material>,
    /// What was dropped last, until the page takes it: only its screens for
    /// that do.
    dropped: Vec<PathBuf>,
    last_id: u64,
}

impl Materials {
    pub fn list(&self) -> Vec<Material> {
        self.files.clone()
    }

    pub fn drop_files(&mut self, paths: Vec<PathBuf>) {
        self.dropped = paths;
    }

    pub fn take_dropped(&mut self) -> Vec<PathBuf> {
        std::mem::take(&mut self.dropped)
    }

    pub fn room(&self) -> usize {
        MAX_SOURCES.saturating_sub(self.files.len())
    }

    /// Only the pack files in it, and whether anything else is left to take.
    pub fn take_dropped_packs(&mut self) -> (Vec<PathBuf>, bool) {
        let (packs, rest): (Vec<_>, Vec<_>) =
            self.take_dropped().into_iter().partition(|path| extension(path) == share::EXTENSION);
        self.dropped = rest;
        (packs, !self.dropped.is_empty())
    }

    /// Add files [`look`] accepted. Returns why some were not.
    pub fn add(&mut self, files: Vec<Material>) -> Vec<String> {
        let mut problems = Vec::new();
        for mut file in files {
            if self.files.iter().any(|f| f.path == file.path) {
                continue;
            }
            if self.files.len() >= MAX_SOURCES {
                problems.push(format!("{} was not added: a pack takes {MAX_SOURCES} files at most.", file.name));
                file.forget();
                continue;
            }
            // Never used twice, so an old id can't name another file.
            self.last_id += 1;
            file.id = self.last_id;
            self.files.push(file);
        }
        problems
    }

    pub fn remove(&mut self, id: u64) {
        self.remove_where(|f| f.id == id);
    }

    /// The pack from these files is made: they are done with. Files added
    /// meanwhile stay.
    pub fn remove_all(&mut self, used: &[NewSource]) {
        self.remove_where(|f| used.iter().any(|s| s.id == f.id));
    }

    fn remove_where(&mut self, gone: impl Fn(&Material) -> bool) {
        self.files.retain(|f| {
            let gone = gone(f);
            if gone {
                f.forget();
            }
            !gone
        });
    }

    /// The files a new pack names, in its order, each once.
    pub fn imports(&self, sources: &[NewSource]) -> Result<Vec<Import>, String> {
        let mut seen = std::collections::HashSet::new();
        sources
            .iter()
            .map(|s| {
                let file = self.files.iter().find(|f| f.id == s.id).filter(|_| seen.insert(s.id));
                let file = file.ok_or("One of the files is not in the list any more.")?;
                Ok(Import { from: file.path.clone(), role: s.role.clone() })
            })
            .collect()
    }

    /// Where the PDF with this id is.
    pub fn pdf(&self, id: u64) -> Result<PathBuf, String> {
        let file = self.files.iter().find(|f| f.id == id && f.kind == "pdf");
        file.map(|f| f.path.clone()).ok_or_else(|| "There is no such PDF.".into())
    }
}

/// Look at files before they are added: the ones a pack can be made from, and
/// what is wrong with the others. Reads them, so not on the main thread.
pub fn look(paths: Vec<PathBuf>) -> (Vec<Material>, Vec<String>) {
    let mut files = Vec::new();
    let mut problems = Vec::new();
    for path in paths {
        let name = path.file_name().unwrap_or(path.as_os_str()).to_string_lossy().into_owned();
        match look_at(&path, &name) {
            Ok(file) => files.push(file),
            Err(e) => problems.push(format!("{name} {e}")),
        }
    }
    (files, problems)
}

/// The same for a file unpacked into a folder of its own, which is ours:
/// both are gone once it is out of the list.
pub fn look_own(path: PathBuf) -> (Vec<Material>, Vec<String>) {
    let (mut files, problems) = look(vec![path.clone()]);
    for file in &mut files {
        file.pasted = true;
    }
    if files.is_empty() {
        let _ = fs::remove_file(&path);
        let _ = path.parent().map(fs::remove_dir);
    }
    (files, problems)
}

/// The same for a pasted file, which is written into `dir` first. The same
/// file pasted again gets the same path, so [`Materials::add`] skips it.
pub fn look_pasted(dir: &Path, name: &str, bytes: &[u8]) -> (Vec<Material>, Vec<String>) {
    let name = plain_name(name);
    let looked = (|| {
        check(&extension(Path::new(&name)), bytes.len() as u64)?;
        let mut hash = DefaultHasher::new();
        bytes.hash(&mut hash);
        let folder = dir.join(format!("{:016x}", hash.finish()));
        let path = folder.join(&name);
        fs::create_dir_all(&folder)
            .and_then(|()| fs::write(&path, bytes))
            .map_err(|e| format!("could not be kept: {e}"))?;
        let file = Material { pasted: true, ..look_at(&path, &name).inspect_err(|_| {
            let _ = fs::remove_file(&path);
            let _ = fs::remove_dir(&folder);
        })? };
        Ok::<_, String>(file)
    })();
    match looked {
        Ok(file) => (vec![file], Vec::new()),
        Err(e) => (Vec::new(), vec![format!("{name} {e}")]),
    }
}

/// What a pasted or imported file is said to be called, as a name and nothing else.
pub fn plain_name(name: &str) -> String {
    let plain: String =
        name.chars().map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { ' ' } else { c }).collect();
    let plain = plain.trim_matches(['.', ' ']);
    if share::check_name(plain).is_ok() {
        return plain.into();
    }
    let kind = extension(Path::new(plain));
    format!("Pasted.{}", if TYPES.contains(&kind.as_str()) { &kind } else { "file" })
}

/// Whether a pack can be made from a file of this kind and size.
pub fn check(kind: &str, size: u64) -> Result<(), String> {
    if !TYPES.contains(&kind) {
        return Err("is not a kind of file Prep can read. Save it as a PDF instead.".into());
    }
    if size == 0 {
        return Err("is empty.".into());
    }
    if size > MAX_READ {
        return Err(format!("is too large ({} MB at most).", MAX_READ / 1024 / 1024));
    }
    Ok(())
}

fn look_at(path: &Path, name: &str) -> Result<Material, String> {
    let meta = fs::metadata(path).map_err(|_| "can't be opened.")?;
    if meta.is_dir() {
        return Err("is a folder. Add the files in it instead.".into());
    }
    let kind = extension(path);
    check(&kind, meta.len())?;
    let file = fs::File::open(path).map_err(|_| "can't be opened.")?;
    let (text, pages) = match kind.as_str() {
        "docx" | "pptx" => {
            let found = extract(&kind, BufReader::new(file))?;
            (found.text, found.slides)
        }
        "txt" | "md" => {
            let mut start = Vec::new();
            let limit = SAMPLE_CHARS as u64 * 4;
            file.take(limit).read_to_end(&mut start).map_err(|_| "can't be read.")?;
            (String::from_utf8_lossy(&start).into_owned(), None)
        }
        _ => (String::new(), None),
    };
    Ok(Material {
        id: 0,
        name: name.into(),
        kind,
        size: meta.len(),
        pages,
        sample: text.chars().take(SAMPLE_CHARS).collect(),
        path: path.into(),
        pasted: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::extract::tests::docx_with;

    struct Folder(PathBuf);

    impl Folder {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("prep-materials-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
            let path = self.0.join(name);
            fs::write(&path, bytes).unwrap();
            path
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn source(id: u64) -> NewSource {
        NewSource { id, role: "notes".into() }
    }

    #[test]
    fn good_files_are_taken_and_the_rest_say_why_not() {
        let dir = Folder::new();
        let (files, problems) = look(vec![
            dir.file("Ziele.PDF", b"%PDF"),
            dir.file("Notizen.docx", &docx_with("<w:p><w:t>Die Prämie</w:t></w:p>")),
            dir.file("text.md", "ü".repeat(9000).as_bytes()),
            dir.file("old.doc", b"x"),
            dir.file("leer.txt", b""),
            dir.file("kaputt.docx", b"x"),
            dir.file("noext", b"x"),
            dir.0.join("gone.pdf"),
            dir.0.clone(),
        ]);
        let got: Vec<(&str, &str, usize)> =
            files.iter().map(|f| (f.name.as_str(), f.kind.as_str(), f.sample.chars().count())).collect();
        assert_eq!(got, [("Ziele.PDF", "pdf", 0), ("Notizen.docx", "docx", 10), ("text.md", "md", SAMPLE_CHARS)]);
        assert_eq!(problems.len(), 6, "{problems:?}");
        assert!(problems[0].starts_with("old.doc is not a kind"));
        assert_eq!(problems[1], "leer.txt is empty.");
        assert!(problems[5].ends_with("is a folder. Add the files in it instead."));
    }

    #[test]
    fn the_page_never_gets_a_path() {
        let dir = Folder::new();
        let (files, _) = look(vec![dir.file("a.pdf", b"x")]);
        let json = serde_json::to_string(&files).unwrap();
        assert!(json.contains("a.pdf") && !json.contains("prep-materials") && !json.contains("path"), "{json}");
    }

    #[test]
    fn files_are_named_by_ids_that_are_never_used_again() {
        let dir = Folder::new();
        let (a, b) = (dir.file("a.pdf", b"x"), dir.file("b.txt", b"x"));
        let mut m = Materials::default();
        assert!(m.add(look(vec![a.clone(), b.clone()]).0).is_empty());
        m.add(look(vec![a.clone()]).0);
        assert_eq!(m.list().iter().map(|f| f.id).collect::<Vec<_>>(), [1, 2]);
        assert_eq!(m.pdf(1).unwrap(), a);
        assert!(m.pdf(2).is_err() && m.pdf(9).is_err());

        let imports = m.imports(&[source(2), source(1)]).unwrap();
        assert_eq!(imports.iter().map(|i| &i.from).collect::<Vec<_>>(), [&b, &a]);
        assert!(m.imports(&[source(1), source(1)]).is_err());
        m.remove(1);
        assert!(m.imports(&[source(1)]).is_err());
        m.add(look(vec![a]).0);
        assert_eq!(m.list()[1].id, 3);
        m.remove_all(&[source(2)]);
        assert_eq!(m.list().iter().map(|f| f.id).collect::<Vec<_>>(), [3]);
    }

    #[test]
    fn a_pack_takes_a_limited_number_of_files() {
        let dir = Folder::new();
        let paths = (0..MAX_SOURCES + 2).map(|i| dir.file(&format!("{i}.txt"), b"x")).collect();
        let mut m = Materials::default();
        let problems = m.add(look(paths).0);
        assert_eq!((m.list().len(), problems.len()), (MAX_SOURCES, 2));
    }

    #[test]
    fn a_pasted_file_is_kept_until_it_is_out_of_the_list() {
        let dir = Folder::new();
        let pasted = dir.0.join("pasted");
        let kept = || fs::read_dir(&pasted).unwrap().count();
        let mut m = Materials::default();
        // The same file twice is one. Another one of that name is not.
        for bytes in [b"one", b"one", b"two"] {
            let (found, problems) = look_pasted(&pasted, "Notizen (1).txt", bytes);
            assert!(problems.is_empty() && m.add(found).is_empty());
        }
        let list = m.list();
        let got: Vec<(&str, &str)> = list.iter().map(|f| (f.name.as_str(), f.sample.as_str())).collect();
        assert_eq!(got, [("Notizen (1).txt", "one"), ("Notizen (1).txt", "two")]);
        assert_eq!(fs::read(&m.imports(&[source(2)]).unwrap()[0].from).unwrap(), b"two");
        assert_eq!(kept(), 2);
        m.remove(1);
        assert_eq!(kept(), 1);
        m.remove_all(&[source(2)]);
        assert_eq!(kept(), 0);

        // Only our own copies go.
        let own = dir.file("own.txt", b"x");
        m.add(look(vec![own.clone()]).0);
        m.remove(3);
        assert!(own.exists() && m.list().is_empty());

        // What can't be added isn't kept.
        for (name, bytes) in [("run.exe", &b"x"[..]), ("leer.txt", b""), ("kaputt.docx", b"x")] {
            let (found, problems) = look_pasted(&pasted, name, bytes);
            assert!(found.is_empty() && problems[0].starts_with(name), "{problems:?}");
        }
        m.add(look((0..MAX_SOURCES).map(|i| dir.file(&format!("{i}.txt"), b"x")).collect()).0);
        assert_eq!(m.add(look_pasted(&pasted, "more.txt", b"x").0).len(), 1);
        assert_eq!(kept(), 0);
    }

    #[test]
    fn a_pasted_name_is_only_ever_a_name() {
        assert_eq!(plain_name("Lösungen (2) #1.pdf"), "Lösungen (2) #1.pdf");
        assert_eq!(plain_name("../../evil.txt"), "evil.txt");
        assert_eq!(plain_name("C:\\x\\evil.txt"), "C  x evil.txt");
        assert_eq!(plain_name(".hidden.md"), "hidden.md");
        for name in ["nul.txt", &format!("{}.txt", "x".repeat(300))] {
            assert_eq!(plain_name(name), "Pasted.txt");
        }
        for name in ["", "..", "con"] {
            assert_eq!(plain_name(name), "Pasted.file", "{name}");
        }
    }

    #[test]
    fn a_drop_is_taken_once() {
        let mut m = Materials::default();
        m.drop_files(vec!["old".into()]);
        m.drop_files(vec!["new".into()]);
        assert_eq!(m.take_dropped(), [PathBuf::from("new")]);
        assert!(m.take_dropped().is_empty());
    }

    #[test]
    fn dropped_packs_are_taken_apart_from_materials() {
        let mut m = Materials::default();
        m.drop_files(vec!["a.pdf".into(), "Recht.PREPPACK".into()]);
        assert_eq!(m.take_dropped_packs(), (vec!["Recht.PREPPACK".into()], true));
        assert_eq!(m.take_dropped_packs(), (vec![], true));
        assert_eq!(m.take_dropped(), [PathBuf::from("a.pdf")]);
        m.drop_files(vec!["b.preppack".into()]);
        assert_eq!(m.take_dropped_packs(), (vec!["b.preppack".into()], false));
    }
}
