//! The extension's direct install: which release fits, whether it is genuine,
//! and the one folder the browser loads it from (docs/EXTENSION.md).
//!
//! A release is `release.json`, its minisign signature, and a ZIP. The
//! signature is over `release.json`, which has the ZIP's size and SHA-256. The
//! key is not the one Prep's own updates are signed with. Nothing is unpacked
//! before all of it has been checked.

use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Cursor, Read};
use std::path::{Path, PathBuf};

use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::browser::PROTOCOLS;
use crate::imports::hex;
use crate::{parse_version, share};

/// The public half of the key releases are signed with. The owner has the
/// other half. Without a key, no release is accepted at all.
pub const RELEASE_KEY: Option<&str> = Some("RWQj5ahJ3MrfpGtQsmAdl1B0KOJrNH9fBbmxCF3OFrQvXuxKmwIJhM8G");

pub const MAX_INFO: u64 = 64 * 1024;
pub const MAX_ZIP: u64 = 10 * 1024 * 1024;
const MAX_UNPACKED: u64 = 30 * 1024 * 1024;
const MAX_FILES: usize = 200;

const CURRENT: &str = "extension";
/// The version before, to go back to.
const PREVIOUS: &str = "extension.previous";
/// Checked and unpacked, about to take its place.
const NEXT: &str = "extension.next";
/// Being unpacked. Never used as it is.
const PART: &str = "extension.part";
/// What was in the folder while it is being replaced.
const ASIDE: &str = "extension.aside";
/// There while folders are being moved.
const JOURNAL: &str = "extension.journal";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Release {
    pub version: String,
    pub zip: String,
    pub size: u64,
    pub sha256: String,
    pub protocols: (u32, u32),
    /// The oldest Prep it works with.
    pub min_prep: String,
    pub permissions: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Fit {
    Fits,
    UpdatePrep,
    /// It only speaks protocols this Prep has dropped.
    TooOld,
}

impl Release {
    /// Read a `release.json`, but only a genuine one for this version.
    pub fn read(json: &[u8], signature: &str, key: &str, version: &str) -> Result<Self, String> {
        const BAD: &str = "This release of the extension isn't signed by Prep's developer, so it wasn't used.";
        let key = PublicKey::from_base64(key).map_err(|_| BAD)?;
        let signature = Signature::decode(signature).map_err(|_| BAD)?;
        // Without the old kind of signature.
        key.verify(json, &signature, false).map_err(|_| BAD)?;
        let release: Self = serde_json::from_slice(json).map_err(|_| "This release of the extension can't be read.")?;
        let right = release.version == version
            && parse_version(&release.version).is_some()
            && parse_version(&release.min_prep).is_some()
            && release.zip == format!("prep-extension-{version}.zip")
            && (1..=MAX_ZIP).contains(&release.size)
            && release.sha256.len() == 64
            && release.protocols.0 <= release.protocols.1;
        // A signed release under another tag would be an unnoticed downgrade.
        if right { Ok(release) } else { Err("This release of the extension doesn't fit its version.".into()) }
    }

    pub fn fit(&self, prep: &str) -> Fit {
        if self.protocols.0 > PROTOCOLS.1 || parse_version(&self.min_prep) > parse_version(prep) {
            Fit::UpdatePrep
        } else if self.protocols.1 < PROTOCOLS.0 {
            Fit::TooOld
        } else {
            Fit::Fits
        }
    }
}

/// The versions in GitHub's list, newest first, without drafts and previews.
pub fn versions(list: &Json) -> Vec<String> {
    let flag = |r: &Json, name: &str| r[name].as_bool().unwrap_or(false);
    let mut found: Vec<String> = list
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| !flag(r, "draft") && !flag(r, "prerelease"))
        .filter_map(crate::release_version)
        .filter(|v| crate::settings::is_version(v))
        .collect();
    found.sort_by_key(|v| std::cmp::Reverse(parse_version(v)));
    found.dedup();
    found
}

/// What the folder the browser loads has in it.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Installed {
    pub version: Option<String>,
    /// The one that can be gone back to.
    pub previous: Option<String>,
    /// The folder is there, but isn't a whole extension.
    pub broken: bool,
}

pub struct Folder(PathBuf);

fn failed(what: &'static str) -> impl Fn(io::Error) -> String {
    move |e| match e.kind() {
        io::ErrorKind::StorageFull => "There is no room left on the disk.".into(),
        kind => format!("Could not {what} ({kind})."),
    }
}

/// The manifest's version and all its permissions, sorted.
fn manifest(dir: &Path) -> Option<(String, Vec<String>)> {
    let json: Json = serde_json::from_slice(&fs::read(dir.join("manifest.json")).ok()?).ok()?;
    let version = json["version"].as_str().filter(|v| crate::settings::is_version(v))?.to_owned();
    let mut permissions = Vec::new();
    for list in ["permissions", "host_permissions", "optional_permissions", "optional_host_permissions"] {
        permissions.extend(json[list].as_array().into_iter().flatten().filter_map(|p| p.as_str().map(String::from)));
    }
    permissions.sort();
    Some((version, permissions))
}

fn remove(dir: &Path) -> io::Result<()> {
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

fn unpack(zip: &[u8], to: &Path, mut left: u64) -> Result<(), String> {
    const BAD: &str = "The downloaded extension is damaged.";
    let mut zip = ZipArchive::new(Cursor::new(zip)).map_err(|_| BAD)?;
    if zip.len() > MAX_FILES {
        return Err(BAD.into());
    }
    let mut seen = HashSet::new();
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|_| BAD)?;
        if entry.is_dir() {
            continue;
        }
        let name = entry.name().map_err(|_| BAD)?.into_owned();
        let kind = entry.unix_mode().unwrap_or(0) & 0o170_000;
        let plain = !entry.is_symlink() && (kind == 0 || kind == 0o100_000);
        if !plain || share::check_name(&name).is_err() || !seen.insert(name.to_lowercase()) {
            return Err(BAD.into());
        }
        let path = to.join(&name);
        fs::create_dir_all(path.parent().unwrap_or(to)).map_err(failed("unpack the extension"))?;
        let mut file = File::create_new(&path).map_err(failed("unpack the extension"))?;
        // Counted as it comes out: what the zip says can be wrong.
        let size = io::copy(&mut (&mut entry).take(left + 1), &mut file).map_err(failed("unpack the extension"))?;
        left = left.checked_sub(size).ok_or(BAD)?;
        file.sync_all().map_err(failed("unpack the extension"))?;
    }
    Ok(())
}

impl Folder {
    /// `dir` is `browser/` in the app's data folder.
    pub fn new(dir: PathBuf) -> Self {
        Self(dir)
    }

    fn at(&self, name: &str) -> PathBuf {
        self.0.join(name)
    }

    /// The folder to choose in the browser. It never changes.
    pub fn path(&self) -> PathBuf {
        self.at(CURRENT)
    }

    pub fn installed(&self) -> Installed {
        let version = manifest(&self.path()).map(|(v, _)| v);
        Installed {
            broken: version.is_none() && self.path().exists(),
            previous: manifest(&self.at(PREVIOUS)).map(|(v, _)| v),
            version,
        }
    }

    /// What this release may do that the installed one may not.
    pub fn new_permissions(&self, release: &Release) -> Vec<String> {
        let Some((_, old)) = manifest(&self.path()) else { return Vec::new() };
        release.permissions.iter().filter(|p| !old.contains(p)).cloned().collect()
    }

    /// Install a release that [`Release::read`] accepted. Not an older one,
    /// unless the one there is broken.
    pub fn install(&self, release: &Release, zip: &[u8]) -> Result<(), String> {
        self.recover()?;
        if zip.len() as u64 != release.size || hex(&Sha256::digest(zip)) != release.sha256 {
            return Err("The downloaded extension isn't the one that was signed. Try again.".into());
        }
        let there = self.installed().version;
        if there.as_deref().and_then(parse_version) > parse_version(&release.version) {
            return Err("A newer version of the extension is installed already.".into());
        }
        let part = self.at(PART);
        remove(&part).and_then(|()| fs::create_dir_all(&part)).map_err(failed("make the extension's folder"))?;
        let unpacked = unpack(zip, &part, MAX_UNPACKED).and_then(|()| {
            let mut signed = release.permissions.clone();
            signed.sort();
            // What was signed has to be what the browser will see.
            if manifest(&part) == Some((release.version.clone(), signed)) {
                Ok(())
            } else {
                Err("The extension isn't what its release says.".into())
            }
        });
        if let Err(e) = unpacked {
            let _ = remove(&part);
            return Err(e);
        }
        remove(&self.at(NEXT)).and_then(|()| fs::rename(&part, self.at(NEXT))).map_err(failed("prepare the extension"))?;
        // The same again repairs it: the version before stays the one to go back to.
        let keep = there.is_some() && there.as_deref() != Some(release.version.as_str());
        self.swap(keep)
    }

    /// Go back to the version before. The one now there can be gone back to.
    pub fn restore(&self) -> Result<(), String> {
        self.recover()?;
        if manifest(&self.at(PREVIOUS)).is_none() {
            return Err("There is no earlier version to go back to.".into());
        }
        remove(&self.at(NEXT))
            .and_then(|()| fs::rename(self.at(PREVIOUS), self.at(NEXT)))
            .map_err(failed("restore the extension"))?;
        self.swap(self.installed().version.is_some())
    }

    /// Put NEXT in its place. `keep`: what was there becomes PREVIOUS.
    fn swap(&self, keep: bool) -> Result<(), String> {
        let journal = self.at(JOURNAL);
        let started = fs::write(&journal, if keep { "keep" } else { "drop" })
            .and_then(|()| File::options().write(true).open(&journal)?.sync_all());
        if let Err(e) = started {
            let _ = fs::remove_file(&journal);
            return Err(failed("replace the extension")(e));
        }
        self.finish().map_err(|e| {
            // Put back what was there; the next start tries to finish.
            if !self.path().exists() && self.at(ASIDE).exists() {
                let _ = fs::rename(self.at(ASIDE), self.path());
            }
            failed("replace the extension. Close the browser and try again")(e)
        })
    }

    /// The steps of a swap. Each can have been done before a crash.
    fn finish(&self) -> io::Result<()> {
        let keep = fs::read_to_string(self.at(JOURNAL))? == "keep";
        if self.at(NEXT).exists() {
            if self.path().exists() {
                remove(&self.at(ASIDE))?;
                fs::rename(self.path(), self.at(ASIDE))?;
            }
            fs::rename(self.at(NEXT), self.path())?;
        }
        if self.at(ASIDE).exists() {
            if !self.path().exists() {
                fs::rename(self.at(ASIDE), self.path())?;
            } else if keep {
                remove(&self.at(PREVIOUS))?;
                fs::rename(self.at(ASIDE), self.at(PREVIOUS))?;
            } else {
                remove(&self.at(ASIDE))?;
            }
        }
        fs::remove_file(self.at(JOURNAL))
    }

    /// Finish what a crash interrupted. At start, and before any change.
    pub fn recover(&self) -> Result<(), String> {
        if self.at(JOURNAL).exists() {
            self.finish().map_err(failed("finish the extension's last update. Close the browser and try again"))?;
        }
        // Without a journal, its swap never began.
        for left in [PART, NEXT] {
            remove(&self.at(left)).map_err(failed("tidy up the extension's folder"))?;
        }
        Ok(())
    }

    /// Delete all versions, for Remove. The browser's own entry is the user's.
    pub fn remove_all(&self) -> Result<(), String> {
        for name in [CURRENT, PREVIOUS, NEXT, PART, ASIDE] {
            remove(&self.at(name)).map_err(failed("delete the extension's folder"))?;
        }
        let _ = fs::remove_file(self.at(JOURNAL));
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use minisign::KeyPair;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    struct Test(Folder);

    impl Test {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("prep-release-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(Folder::new(dir))
        }

        fn names(&self) -> Vec<String> {
            let mut names: Vec<String> =
                fs::read_dir(&self.0 .0).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            names
        }

        fn version(&self) -> String {
            self.0.installed().version.unwrap_or_default()
        }
    }

    impl Drop for Test {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0 .0);
        }
    }

    fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        for (name, data) in files {
            zip.start_file(*name, SimpleFileOptions::default()).unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }

    fn manifest_of(version: &str) -> String {
        format!(r#"{{"version":"{version}","permissions":["storage"],"optional_permissions":["tabs"]}}"#)
    }

    fn release_of(version: &str, zip: &[u8]) -> Release {
        Release {
            version: version.into(),
            zip: format!("prep-extension-{version}.zip"),
            size: zip.len() as u64,
            sha256: hex(&Sha256::digest(zip)),
            protocols: (1, 1),
            min_prep: "0.4.0".into(),
            permissions: vec!["tabs".into(), "storage".into()],
        }
    }

    fn install(t: &Test, version: &str) -> Result<(), String> {
        let zip = zip_of(&[("manifest.json", manifest_of(version).as_bytes()), ("js/worker.js", version.as_bytes())]);
        t.0.install(&release_of(version, &zip), &zip)
    }

    /// A throwaway key each time, never written anywhere.
    fn sign(keys: &KeyPair, json: &[u8]) -> String {
        minisign::sign(None, &keys.sk, json, None, None).unwrap().into_string()
    }

    #[test]
    fn only_a_release_signed_with_the_key_for_its_version_is_read() {
        let (keys, other) = (KeyPair::generate_unencrypted_keypair().unwrap(), KeyPair::generate_unencrypted_keypair().unwrap());
        let key = keys.pk.to_base64();
        let release = release_of("1.2.0", b"zip");
        let json = serde_json::to_vec(&release).unwrap();
        let signature = sign(&keys, &json);
        assert_eq!(Release::read(&json, &signature, &key, "1.2.0"), Ok(release.clone()));

        assert!(Release::read(&json, &sign(&other, &json), &key, "1.2.0").unwrap_err().contains("isn't signed"));
        assert!(Release::read(&json, "", &key, "1.2.0").is_err());
        assert!(Release::read(&json, &signature, "", "1.2.0").is_err());
        let changed = serde_json::to_vec(&Release { sha256: "0".repeat(64), ..release.clone() }).unwrap();
        assert!(Release::read(&changed, &signature, &key, "1.2.0").unwrap_err().contains("isn't signed"));
        // An old, genuine release under a newer tag.
        assert!(Release::read(&json, &signature, &key, "1.3.0").unwrap_err().contains("doesn't fit"));
        for wrong in [
            Release { zip: "../x.zip".into(), ..release.clone() },
            Release { size: MAX_ZIP + 1, ..release.clone() },
            Release { min_prep: "new".into(), ..release.clone() },
            Release { protocols: (2, 1), ..release },
        ] {
            let json = serde_json::to_vec(&wrong).unwrap();
            assert!(Release::read(&json, &sign(&keys, &json), &key, "1.2.0").is_err(), "{wrong:?}");
        }
        assert!(Release::read(b"{}", &sign(&keys, b"{}"), &key, "1.2.0").is_err());
    }

    /// testdata/ was signed by minisign 0.11, as the release workflow does it,
    /// with a throwaway key that wasn't kept.
    #[test]
    fn what_the_release_workflow_signs_is_accepted() {
        let json = include_bytes!("testdata/release.json");
        let signature = include_str!("testdata/release.json.minisig");
        let key = include_str!("testdata/release.pub").trim();
        let release = Release::read(json, signature, key, "0.1.0").unwrap();
        assert_eq!((release.min_prep.as_str(), release.protocols), ("0.4.0", (1, 1)));
        let mut changed = json.to_vec();
        changed[20] ^= 1;
        assert!(Release::read(&changed, signature, key, "0.1.0").is_err());
    }

    #[test]
    fn the_key_is_a_real_one_and_not_the_updaters() {
        use base64::prelude::{Engine as _, BASE64_STANDARD};
        let key = RELEASE_KEY.unwrap();
        assert!(PublicKey::from_base64(key).is_ok());
        assert_ne!(key, include_str!("testdata/release.pub").trim(), "the tests' key");
        let config: Json = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        let updater = BASE64_STANDARD.decode(config["plugins"]["updater"]["pubkey"].as_str().unwrap()).unwrap();
        assert!(!String::from_utf8(updater).unwrap().contains(key));
    }

    #[test]
    fn the_newest_release_that_fits_can_be_found() {
        let list = serde_json::json!([
            { "tag_name": "v0.9.0" }, { "tag_name": "v0.10.0" }, { "tag_name": "v2.0.0", "draft": true },
            { "tag_name": "v1.0.0", "prerelease": true }, { "tag_name": "../x" }, {}
        ]);
        assert_eq!(versions(&list), ["0.10.0", "0.9.0"]);
        assert!(versions(&serde_json::json!({ "message": "rate limited" })).is_empty());
        let release = release_of("1.0.0", b"x");
        assert_eq!(release.fit("0.4.0"), Fit::Fits);
        assert_eq!(release.fit("0.3.9"), Fit::UpdatePrep);
        assert_eq!(Release { protocols: (2, 3), ..release.clone() }.fit("9.0.0"), Fit::UpdatePrep);
        assert_eq!(Release { protocols: (0, 0), ..release }.fit("9.0.0"), Fit::TooOld);
    }

    #[test]
    fn updates_keep_the_folder_and_can_be_undone() {
        let t = Test::new();
        assert_eq!(t.0.installed(), Installed::default());
        assert!(t.0.restore().is_err());
        let path = t.0.path();
        install(&t, "1.0.0").unwrap();
        assert_eq!(t.names(), ["extension"]);
        install(&t, "1.1.0").unwrap();
        assert_eq!(t.names(), ["extension", "extension.previous"]);
        assert_eq!((t.0.path(), t.version().as_str()), (path.clone(), "1.1.0"));
        assert_eq!(fs::read_to_string(path.join("js/worker.js")).unwrap(), "1.1.0");
        assert!(install(&t, "1.0.0").unwrap_err().contains("newer"));
        // The same again repairs it, and keeps what can be gone back to.
        fs::write(path.join("js/worker.js"), "changed").unwrap();
        install(&t, "1.1.0").unwrap();
        assert_eq!(fs::read_to_string(path.join("js/worker.js")).unwrap(), "1.1.0");
        assert_eq!(t.0.installed().previous.as_deref(), Some("1.0.0"));
        t.0.restore().unwrap();
        assert_eq!(t.0.installed(), Installed { version: Some("1.0.0".into()), previous: Some("1.1.0".into()), broken: false });
        // Broken, any version that fits can be installed.
        fs::remove_file(path.join("manifest.json")).unwrap();
        assert!(t.0.installed().broken);
        install(&t, "0.9.0").unwrap();
        assert_eq!(t.version(), "0.9.0");
        t.0.remove_all().unwrap();
        assert!(t.names().is_empty());
    }

    #[test]
    fn a_wrong_or_unsafe_zip_changes_nothing() {
        let t = Test::new();
        install(&t, "1.0.0").unwrap();
        let good = manifest_of("1.1.0");
        let good = ("manifest.json", good.as_bytes());
        let refused = |zip: Vec<u8>| {
            assert!(t.0.install(&release_of("1.1.0", &zip), &zip).is_err());
            assert_eq!((t.names(), t.version().as_str()), (vec!["extension".to_string()], "1.0.0"));
        };
        for name in ["../evil.js", "/evil.js", "C:/evil.js", "a\\..\\evil.js", "con.js", ".hidden", "x.js:stream", "MANIFEST.json"] {
            refused(zip_of(&[good, (name, b"x")]));
        }
        let mut link = ZipWriter::new_append(Cursor::new(zip_of(&[good]))).unwrap();
        link.add_symlink("link", "../..", SimpleFileOptions::default()).unwrap();
        refused(link.finish().unwrap().into_inner());
        // Small as a zip, large when it comes out.
        refused(zip_of(&[good, ("big", &vec![0; MAX_UNPACKED as usize + 1])]));
        let names: Vec<String> = (0..MAX_FILES).map(|n| format!("{n}.js")).collect();
        refused(zip_of(&std::iter::once(good).chain(names.iter().map(|n| (n.as_str(), &b"x"[..]))).collect::<Vec<_>>()));
        refused(zip_of(&[("other.js", b"x")]));
        refused(zip_of(&[("manifest.json", manifest_of("1.2.0").as_bytes())]));
        // More than what was signed.
        refused(zip_of(&[("manifest.json", br#"{"version":"1.1.0","permissions":["storage","tabs","cookies"]}"#)]));
        refused(b"no zip".to_vec());
        let zip = zip_of(&[good]);
        let release = release_of("1.1.0", &zip);
        assert!(t.0.install(&release, &zip[1..]).unwrap_err().contains("isn't the one"));
        assert!(t.0.install(&Release { sha256: "0".repeat(64), ..release }, &zip).unwrap_err().contains("isn't the one"));
        assert_eq!(t.version(), "1.0.0");
    }

    #[test]
    fn a_crash_at_any_step_leaves_a_whole_extension() {
        let make = |t: &Test, name: &str, version: &str| {
            let dir = t.0.at(name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(dir.join("manifest.json"), manifest_of(version)).unwrap();
        };
        // What is there at each step of 1 to 2, and the version after it.
        for (folders, journal, version, previous) in [
            (&[(CURRENT, "1.0.0"), (PART, "2.0.0")][..], false, "1.0.0", None),
            (&[(CURRENT, "1.0.0"), (NEXT, "2.0.0")], false, "1.0.0", None),
            (&[(CURRENT, "1.0.0"), (NEXT, "2.0.0")], true, "2.0.0", Some("1.0.0")),
            (&[(ASIDE, "1.0.0"), (NEXT, "2.0.0")], true, "2.0.0", Some("1.0.0")),
            (&[(ASIDE, "1.0.0"), (CURRENT, "2.0.0")], true, "2.0.0", Some("1.0.0")),
            (&[(PREVIOUS, "1.0.0"), (CURRENT, "2.0.0")], true, "2.0.0", Some("1.0.0")),
            (&[(ASIDE, "1.0.0")], true, "1.0.0", None),
        ] {
            let t = Test::new();
            for (name, version) in folders {
                make(&t, name, version);
            }
            if journal {
                fs::write(t.0.at(JOURNAL), "keep").unwrap();
            }
            t.0.recover().unwrap();
            t.0.recover().unwrap();
            let found = t.0.installed();
            assert_eq!((found.version.as_deref(), found.previous.as_deref()), (Some(version), previous), "{folders:?}");
            assert!(t.names().iter().all(|n| n == CURRENT || n == PREVIOUS), "{:?}", t.names());
        }
    }

    #[test]
    fn new_permissions_are_named_before_an_update() {
        let t = Test::new();
        let more = Release { permissions: vec!["storage".into(), "downloads".into()], ..release_of("1.1.0", b"x") };
        assert!(t.0.new_permissions(&more).is_empty(), "nothing is installed yet");
        install(&t, "1.0.0").unwrap();
        assert_eq!(t.0.new_permissions(&more), ["downloads"]);
    }
}
