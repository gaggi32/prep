//! `.preppack` files: a pack as one zip file, to keep or pass on.
//!
//! It has pack.json, request.json and what is in [`FOLDERS`]. Not `export/`:
//! Prep can make those files again, and it opens a pack's exported web pages
//! in the browser because it made them itself, which would not be true of
//! ones that came with a file. Hidden files (the history) and links are left
//! out too, and so are the session, scores and chats of this computer.
//!
//! A file can come from anyone, so nothing in it is trusted: where an entry
//! may go, its name, what kind it is, and how much comes out of it are all
//! checked, and the two JSON files are read and written anew.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, BufReader, BufWriter, Read, Seek, Write};
use std::path::{Component, Path};
use std::sync::Mutex;

use rusqlite::Connection;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::packs::{self, find_file, list_files, PackFile, Request, MAX_FILES, MAX_JSON, PACK_FILE, REQUEST_FILE};

pub const EXTENSION: &str = "preppack";
const FOLDERS: &[&str] = &["sources", "work", "out", "files"];
/// Compressed already: doing it again takes long and saves next to nothing.
const COMPRESSED: &[&str] = &["pdf", "png", "jpg", "jpeg", "docx", "pptx"];

/// What all files of one pack may unpack to together: 40 large PDFs.
const MAX_UNPACKED: u64 = 1024 * 1024 * 1024;
/// Of one entry's name, also so its path isn't too long for Windows.
const MAX_NAME: usize = 200;

const NOT_A_PACK: &str = "This is not a pack Prep can read. It may be damaged, or from a newer version.";
const TOO_BIG: &str = "This pack is too large.";

// ---- writing ---------------------------------------------------------------------

/// Write the pack at `dir` to `to`, replacing a file that is there. Nothing is
/// left behind when it fails.
pub fn write(dir: &Path, to: &Path) -> Result<(), String> {
    let part = to.with_extension(format!("{EXTENSION}.part"));
    let written = (|| {
        let file = File::create(&part).map_err(|e| format!("Could not write {}: {e}", to.display()))?;
        write_to(dir, BufWriter::new(file))?;
        fs::rename(&part, to).map_err(|e| format!("Could not write {}: {e}", to.display()))
    })();
    if written.is_err() {
        let _ = fs::remove_file(&part);
    }
    written
}

fn write_to(dir: &Path, out: impl Write + Seek) -> Result<(), String> {
    let failed = |e: &dyn std::fmt::Display| format!("Could not write the file: {e}");
    let mut pack: PackFile = packs::read_pack_file(dir)?;
    pack.session_id = None;
    let req: Request = packs::read_json(dir, REQUEST_FILE)?;

    let mut zip = ZipWriter::new(out);
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    for (name, json) in [(PACK_FILE, serde_json::to_vec_pretty(&pack)), (REQUEST_FILE, serde_json::to_vec_pretty(&req))] {
        zip.start_file(name, options).map_err(|e| failed(&e))?;
        zip.write_all(&json.map_err(|e| failed(&e))?).map_err(|e| failed(&e))?;
    }
    let files = list_files(dir)?;
    // It stops listing there, so some may be missing.
    if files.len() >= MAX_FILES {
        return Err(format!("This pack has too many files ({MAX_FILES} at most)."));
    }
    let mut left = MAX_UNPACKED;
    // Only what could be read again: better to say so now than then.
    for file in files.iter().filter(|f| in_folder(&f.path)) {
        check_name(&file.path)?;
        let from = File::open(find_file(dir, &file.path)?.real).map_err(|e| format!("Could not read {}: {e}", file.path))?;
        let stored = COMPRESSED.contains(&packs::extension(Path::new(&file.path)).as_str());
        let method = if stored { CompressionMethod::Stored } else { CompressionMethod::Deflated };
        zip.start_file(file.path.as_str(), options.compression_method(method)).map_err(|e| failed(&e))?;
        let size = io::copy(&mut from.take(left + 1), &mut zip).map_err(|e| format!("Could not save {}: {e}", file.path))?;
        left = left.checked_sub(size).ok_or(TOO_BIG)?;
    }
    zip.finish().and_then(|mut out| Ok(out.flush()?)).map_err(|e| failed(&e))
}

// ---- reading ---------------------------------------------------------------------

fn in_folder(name: &str) -> bool {
    name.split_once('/').is_some_and(|(top, rest)| FOLDERS.contains(&top) && !rest.is_empty())
}

/// Windows keeps these names for devices, with any ending.
fn is_device(part: &str) -> bool {
    let stem = part.split('.').next().unwrap_or_default().trim_end().to_ascii_uppercase();
    let numbered = (stem.starts_with("COM") || stem.starts_with("LPT"))
        && stem.chars().count() == 4
        && stem.ends_with(|c: char| c.is_ascii_digit() || "¹²³".contains(c));
    numbered || matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
}

/// A plain place in a pack that means the same on every system.
pub fn check_name(name: &str) -> Result<(), String> {
    let plain = |part: &str| {
        let mut parts = Path::new(part).components();
        matches!((parts.next(), parts.next()), (Some(Component::Normal(p)), None) if p == part)
            && !part.starts_with('.')
            // Windows drops them, so two names could be one file.
            && !part.ends_with(['.', ' '])
            && !part.contains(|c: char| c.is_control() || "\\:*?\"<>|".contains(c))
            && !is_device(part)
    };
    if name.chars().count() <= MAX_NAME && name.split('/').count() <= packs::MAX_DEPTH && name.split('/').all(plain) {
        Ok(())
    } else {
        let shown: String = name.chars().filter(|c| !c.is_control()).take(80).collect();
        Err(format!("A file name in this pack can't be used: {shown}"))
    }
}

fn read_part<T: serde::de::DeserializeOwned>(zip: &mut ZipArchive<impl Read + Seek>, name: &str) -> Result<T, String> {
    let mut json = Vec::new();
    let part = zip.by_name(name).map_err(|_| NOT_A_PACK)?;
    part.take(MAX_JSON + 1).read_to_end(&mut json).map_err(|_| NOT_A_PACK)?;
    if json.len() as u64 > MAX_JSON {
        return Err(NOT_A_PACK.into());
    }
    serde_json::from_slice(&json).map_err(|_| NOT_A_PACK.into())
}

/// Unpack what belongs in [`FOLDERS`] into the new folder `dir`.
fn unpack(zip: &mut ZipArchive<impl Read + Seek>, dir: &Path, mut left: u64) -> Result<(), String> {
    let mut seen = HashSet::new();
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|_| NOT_A_PACK)?;
        let name = entry.name().map_err(|_| NOT_A_PACK)?.into_owned();
        // Folders come with their files. Anything else isn't Prep's.
        if entry.is_dir() || !in_folder(&name) {
            continue;
        }
        // Unix zips can have links, pipes and so on.
        let kind = entry.unix_mode().unwrap_or(0) & 0o170_000;
        if entry.is_symlink() || (kind != 0 && kind != 0o100_000) {
            return Err(format!("{name} is not a plain file."));
        }
        check_name(&name)?;
        if !seen.insert(name.to_lowercase()) {
            return Err(format!("{name} is in this pack twice."));
        }
        let to = dir.join(&name);
        let parent = to.parent().ok_or(NOT_A_PACK)?;
        fs::create_dir_all(parent).map_err(|e| format!("Could not make a folder for {name}: {e}"))?;
        // Never over a file that is there: names can be one file in ways not
        // seen above.
        let mut file = File::create_new(&to).map_err(|e| format!("Could not write {name}: {e}"))?;
        // The size a zip states can be wrong, so what comes out is counted.
        let size = io::copy(&mut (&mut entry).take(left + 1), &mut file)
            .map_err(|e| format!("Could not unpack {name}: {e}"))?;
        left = left.checked_sub(size).ok_or(TOO_BIG)?;
    }
    Ok(())
}

/// Add the pack in the file `from`, always as a new one. Returns its id.
pub fn read(conn: &Mutex<Connection>, root: &Path, from: &Path) -> Result<String, String> {
    let file = File::open(from).map_err(|e| format!("Could not open {}: {e}", from.display()))?;
    read_from(conn, root, BufReader::new(file), MAX_UNPACKED)
}

fn read_from(conn: &Mutex<Connection>, root: &Path, file: impl Read + Seek, limit: u64) -> Result<String, String> {
    let mut zip = ZipArchive::new(file).map_err(|_| NOT_A_PACK)?;
    if zip.len() > MAX_FILES {
        return Err(TOO_BIG.into());
    }
    let pack = read_part::<PackFile>(&mut zip, PACK_FILE)?.checked().ok_or(NOT_A_PACK)?;
    let req: Request = read_part(&mut zip, REQUEST_FILE)?;
    packs::adopt(conn, root, req, pack, |dir| unpack(&mut zip, dir, limit))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    use crate::packs::tests::with_pack;

    const SESSION: &str = "4d723402-db5e-4899-9a97-77f52d9828df";

    /// A pack that has been made, with files of every kind, and it as a file.
    fn with_file(test: impl FnOnce(&Mutex<Connection>, &Path, &Path, Vec<u8>)) {
        with_pack(|conn, root, id| {
            let dir = packs::pack_dir(conn, root, id).unwrap();
            for (name, text) in [
                ("out/guide.md", "# Übersicht"),
                ("work/objectives.md", "LZ1"),
                ("export/Recht.html", "<script>"),
                ("other.txt", "not Prep's"),
            ] {
                fs::write(dir.join(name), text).unwrap();
            }
            fs::create_dir(dir.join("work/.history")).unwrap();
            fs::write(dir.join("work/.history/old.md"), "old").unwrap();
            packs::update(conn, root, id, |pack| {
                pack.status = packs::READY.into();
                pack.checks = serde_json::json!({ "warnings": ["w"] });
                pack.session_id = Some(SESSION.into());
                Ok(())
            })
            .unwrap();
            let mut out = Cursor::new(Vec::new());
            write_to(&dir, &mut out).unwrap();
            test(conn, root, &dir, out.into_inner());
        });
    }

    fn add(conn: &Mutex<Connection>, root: &Path, file: Vec<u8>) -> Result<String, String> {
        read_from(conn, root, Cursor::new(file), 1000)
    }

    /// The file with more in it.
    fn and(file: &[u8], more: impl FnOnce(&mut ZipWriter<Cursor<Vec<u8>>>)) -> Vec<u8> {
        let mut zip = ZipWriter::new_append(Cursor::new(file.to_vec())).unwrap();
        more(&mut zip);
        zip.finish().unwrap().into_inner()
    }

    fn and_file(file: &[u8], name: &str, text: &[u8]) -> Vec<u8> {
        and(file, |zip| {
            zip.start_file(name, SimpleFileOptions::default()).unwrap();
            zip.write_all(text).unwrap();
        })
    }

    fn names(dir: &Path) -> Vec<String> {
        list_files(dir).unwrap().into_iter().map(|f| f.path).collect()
    }

    fn folders(root: &Path) -> usize {
        fs::read_dir(root).unwrap().count()
    }

    #[test]
    fn a_pack_goes_out_and_comes_back_as_a_new_one() {
        with_file(|conn, root, dir, file| {
            let id = add(conn, root, file).unwrap();
            let copy = packs::pack_dir(conn, root, &id).unwrap();
            assert_ne!(copy, dir);
            assert_eq!(
                names(&copy),
                ["out/guide.md", "pack.json", "request.json", "sources/a.txt", "work/objectives.md"]
            );
            assert!(copy.join("export").is_dir() && !copy.join("work/.history").exists());
            assert_eq!(fs::read_to_string(copy.join("out/guide.md")).unwrap(), "# Übersicht");
            let (old, new) = (packs::read_pack_file(dir).unwrap(), packs::read_pack_file(&copy).unwrap());
            assert_ne!(new.id, old.id);
            assert_eq!((new.session_id, new.status.as_str()), (None, packs::READY));
            assert_eq!((&new.title, &new.created, &new.checks), (&old.title, &old.created, &old.checks));
            assert_eq!(old.session_id.as_deref(), Some(SESSION), "the pack itself stays as it is");
            assert!(!packs::rescan(conn, root).unwrap(), "the list is in step");
        });
    }

    #[test]
    fn only_what_is_not_compressed_yet_is_compressed() {
        with_file(|conn, root, dir, _| {
            fs::write(dir.join("sources/b.PDF"), vec![0; 900]).unwrap();
            let mut file = Cursor::new(Vec::new());
            write_to(dir, &mut file).unwrap();
            let mut zip = ZipArchive::new(Cursor::new(file.get_ref())).unwrap();
            assert_eq!(zip.by_name("sources/b.PDF").unwrap().compression(), CompressionMethod::Stored);
            assert_eq!(zip.by_name("out/guide.md").unwrap().compression(), CompressionMethod::Deflated);
            let copy = packs::pack_dir(conn, root, &add(conn, root, file.into_inner()).unwrap()).unwrap();
            assert_eq!(fs::read(copy.join("sources/b.PDF")).unwrap(), vec![0; 900]);
        });
    }

    #[test]
    fn a_file_is_replaced_whole_or_not_at_all() {
        with_file(|conn, root, dir, _| {
            let to = root.parent().unwrap().join("Recht.preppack");
            fs::write(&to, "older").unwrap();
            write(dir, &to).unwrap();
            assert!(read(conn, root, &to).is_ok());
            fs::write(&to, "older").unwrap();
            fs::remove_file(dir.join(REQUEST_FILE)).unwrap();
            assert!(write(dir, &to).is_err());
            assert_eq!(fs::read_to_string(&to).unwrap(), "older");
            assert!(!to.with_extension("preppack.part").exists());
        });
    }

    #[test]
    fn nothing_gets_out_of_the_new_folder() {
        with_file(|conn, root, _, file| {
            let before = folders(root);
            for name in [
                "out/../../evil.txt",
                "out/../pack.json",
                "sources//x",
                "sources/..",
                "sources/a\\..\\..\\evil.txt",
                "out/C:evil.txt",
                "out/x.txt:stream",
                "out/.hidden",
                "work/.claude/settings.json",
                "work/.history/20261129T100000Z/change.json",
                "out/nul.md",
                "out/COM1",
                "out/x. ",
                "out/x./y",
                "out/a\nb",
                "out/1/2/3/4/5/6/7/8/9",
            ] {
                assert!(add(conn, root, and_file(&file, name, b"x")).is_err(), "{name:?}");
                assert_eq!(folders(root), before, "{name:?} left something behind");
            }
            assert!(add(conn, root, and_file(&file, &format!("out/{}", "x".repeat(300)), b"x")).is_err());
            assert!(!root.parent().unwrap().join("evil.txt").exists() && !root.join("evil.txt").exists());
        });
    }

    #[test]
    fn what_is_not_preps_is_left_out() {
        with_file(|conn, root, _, file| {
            for name in ["/evil.txt", "../evil.txt", "C:/evil.txt", "export/evil.html", ".claude/x", "CLAUDE.md", "run.exe", "out/"] {
                let id = add(conn, root, and_file(&file, name, b"x")).unwrap_or_else(|e| panic!("{name}: {e}"));
                assert_eq!(names(&packs::pack_dir(conn, root, &id).unwrap()).len(), 5, "{name}");
            }
            assert!(!root.parent().unwrap().join("evil.txt").exists() && !root.join("evil.txt").exists());
        });
    }

    #[test]
    fn links_doubles_and_bombs_are_refused() {
        with_file(|conn, root, _, file| {
            let before = folders(root);
            let link = and(&file, |zip| zip.add_symlink("out/link", "../../..", SimpleFileOptions::default()).unwrap());
            assert!(add(conn, root, link).unwrap_err().contains("plain file"));
            assert!(add(conn, root, and_file(&file, "out/GUIDE.md", b"x")).unwrap_err().contains("twice"));
            // Small as a zip, large when it comes out.
            let bomb = and_file(&file, "out/x.md", &vec![0; 100_000]);
            assert_eq!(add(conn, root, bomb).unwrap_err(), TOO_BIG);
            let many = and(&file, |zip| {
                for n in 0..MAX_FILES {
                    zip.start_file(format!("out/{n}"), SimpleFileOptions::default()).unwrap();
                }
            });
            assert_eq!(add(conn, root, many).unwrap_err(), TOO_BIG);
            assert_eq!(folders(root), before);
        });
    }

    #[test]
    fn a_file_that_is_no_pack_is_refused() {
        with_file(|conn, root, _, file| {
            let before = folders(root);
            assert_eq!(add(conn, root, b"hello".to_vec()).unwrap_err(), NOT_A_PACK);
            assert!(add(conn, root, file[..file.len() / 2].to_vec()).is_err());
            let with = |pack: &str, request: &str| {
                let empty = ZipWriter::new(Cursor::new(Vec::new())).finish().unwrap().into_inner();
                and_file(&and_file(&empty, PACK_FILE, pack.as_bytes()), REQUEST_FILE, request.as_bytes())
            };
            let mut zip = ZipArchive::new(Cursor::new(&file)).unwrap();
            let pack: serde_json::Value = read_part(&mut zip, PACK_FILE).unwrap();
            let request: serde_json::Value = read_part(&mut zip, REQUEST_FILE).unwrap();
            let changed = |json: &serde_json::Value, key: &str, value: serde_json::Value| {
                let mut json = json.clone();
                json[key] = value;
                json.to_string()
            };
            assert!(add(conn, root, with("{}", &request.to_string())).is_err());
            assert!(add(conn, root, with(&changed(&pack, "version", 2.into()), &request.to_string())).is_err());
            assert!(add(conn, root, with(&pack.to_string(), &changed(&request, "depth", "x".into()))).is_err());
            // Its one material isn't in it, or is somewhere else.
            assert!(add(conn, root, with(&pack.to_string(), &request.to_string())).is_err());
            let outside = serde_json::json!([{ "file": "sources/../../x", "role": "notes" }]);
            let outside = with(&pack.to_string(), &changed(&request, "sources", outside));
            assert!(add(conn, root, and_file(&outside, "sources/a.txt", b"a")).is_err());
            assert!(add(conn, root, with(&" ".repeat(MAX_JSON as usize + 1), &request.to_string())).is_err());
            assert_eq!(folders(root), before);
        });
    }
}
