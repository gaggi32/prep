//! The real helper program, started as a browser starts it, with a stand-in
//! for Prep (examples/stand_in.rs). Each test has its own folder and name.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};

use prep_bridge::{Config, Greeting, BRIDGE_VERSION, CONFIG_FILE, MAX_FRAME};
use serde_json::{json, Value};

const ID: &str = "abcdefghijklmnopabcdefghijklmnop";

struct Setup {
    dir: PathBuf,
}

impl Setup {
    fn new() -> Self {
        let id = uuid::Uuid::new_v4().simple().to_string();
        let dir = std::env::temp_dir().join(format!("pb-{}", &id[..8]));
        fs::create_dir_all(&dir).unwrap();
        let exe = std::env::consts::EXE_SUFFIX;
        let helper = Path::new(env!("CARGO_BIN_EXE_prep-bridge"));
        let stand_in = helper.with_file_name("examples").join(format!("stand_in{exe}"));
        fs::copy(helper, dir.join(format!("helper{exe}"))).unwrap();
        fs::copy(stand_in, dir.join(format!("prep{exe}"))).unwrap();
        let ipc = if cfg!(windows) {
            format!("com.gaggi32.prep.test-{id}")
        } else {
            dir.join("ipc/s").display().to_string()
        };
        let config = Config { app: dir.join(format!("prep{exe}")), ipc, extensions: vec![ID.into()] };
        fs::write(dir.join(CONFIG_FILE), serde_json::to_vec(&config).unwrap()).unwrap();
        Self { dir }
    }

    fn helper(&self) -> PathBuf {
        self.dir.join(format!("helper{}", std::env::consts::EXE_SUFFIX))
    }

    fn call(&self, origin: &str) -> Helper {
        let child = Command::new(self.helper())
            .args([origin, "--parent-window=0"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        Helper(child)
    }
}

impl Drop for Setup {
    fn drop(&mut self) {
        // The programs in it may need a moment to end.
        for _ in 0..20 {
            if fs::remove_dir_all(&self.dir).is_ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }
}

struct Helper(Child);

impl Helper {
    fn send_raw(&mut self, bytes: &[u8]) {
        let to = self.0.stdin.as_mut().unwrap();
        to.write_all(bytes).and_then(|()| to.flush()).unwrap();
    }

    fn send(&mut self, message: &Value) {
        let text = message.to_string();
        self.send_raw(&(text.len() as u32).to_ne_bytes());
        self.send_raw(text.as_bytes());
    }

    fn receive(&mut self) -> Value {
        let from = self.0.stdout.as_mut().unwrap();
        let mut len = [0; 4];
        from.read_exact(&mut len).unwrap();
        let mut frame = vec![0; u32::from_ne_bytes(len) as usize];
        from.read_exact(&mut frame).unwrap();
        serde_json::from_slice(&frame).unwrap()
    }

    /// Close its input. Everything else it wrote, once stdout is closed too.
    fn end(mut self) -> Vec<u8> {
        drop(self.0.stdin.take());
        let mut rest = Vec::new();
        self.0.stdout.take().unwrap().read_to_end(&mut rest).unwrap();
        self.0.wait().unwrap();
        rest
    }
}

fn origin() -> String {
    format!("chrome-extension://{ID}/")
}

fn hello(start: bool) -> Value {
    json!({ "v": 1, "id": "1", "type": "hello", "start": start })
}

fn code(answer: &Value) -> &str {
    answer["code"].as_str().unwrap_or_default()
}

#[test]
fn another_extension_is_refused_and_prep_not_started() {
    let setup = Setup::new();
    for origin in [format!("chrome-extension://{}/", "a".repeat(32)), "https://example.com/".into(), String::new()] {
        let mut helper = setup.call(&origin);
        helper.send(&hello(true));
        let answer = helper.receive();
        assert_eq!((code(&answer), &answer["id"]), ("wrong_origin", &json!("1")), "{origin}");
        assert!(helper.end().is_empty(), "only frames on stdout");
    }
    let mut ours = setup.call(&origin());
    ours.send(&hello(false));
    assert_eq!(code(&ours.receive()), "prep_unavailable", "nothing was started");
}

#[test]
fn prep_is_started_only_when_asked_and_stays() {
    let setup = Setup::new();
    // Only a hello may start it.
    for first in [hello(false), json!({ "v": 1, "id": "1", "type": "show", "start": true })] {
        let mut helper = setup.call(&origin());
        helper.send(&first);
        assert_eq!(code(&helper.receive()), "prep_unavailable");
    }

    let mut helper = setup.call(&origin());
    helper.send(&hello(true));
    let greeting: Greeting = serde_json::from_value(helper.receive()).unwrap();
    assert_eq!(greeting, Greeting { bridge: BRIDGE_VERSION, origin: origin() });
    assert_eq!(helper.receive(), hello(true));
    let long = json!("ü".repeat(200_000));
    helper.send(&long);
    assert_eq!(helper.receive(), long);
    // stdout closes with the helper, so Prep doesn't hold it open.
    assert!(helper.end().is_empty());

    // Prep is still there, without being started again.
    let mut again = setup.call(&origin());
    again.send(&hello(false));
    assert!(again.receive()["bridge"].is_number());
    assert_eq!(again.receive(), hello(false));
    again.send(&json!("stop"));
    assert_eq!(again.receive(), json!("stop"));
    // Once Prep hangs up, the helper ends by itself.
    let mut child = again.0;
    let _open = child.stdin.take();
    assert!(child.wait().unwrap().success());
}

#[test]
fn a_frame_that_is_too_long_ends_it_without_an_answer() {
    let setup = Setup::new();
    let mut helper = setup.call(&origin());
    helper.send_raw(&(MAX_FRAME as u32 + 1).to_ne_bytes());
    assert!(helper.end().is_empty());
}

#[test]
fn a_broken_configuration_is_an_error_not_a_crash() {
    let setup = Setup::new();
    fs::write(setup.dir.join(CONFIG_FILE), r#"{"app":"prep","ipc":"x","extensions":["*"]}"#).unwrap();
    let mut helper = setup.call(&origin());
    helper.send(&hello(true));
    assert_eq!(code(&helper.receive()), "internal");
}

/// Why browsers run a copy (docs/EXTENSION.md): the installer can replace its
/// own file, which on Windows it can't do with one that is running.
#[test]
fn the_installed_helper_can_be_replaced_while_a_copy_runs() {
    let setup = Setup::new();
    let installed = setup.dir.join("installed");
    fs::copy(setup.helper(), &installed).unwrap();
    // It waits for its first frame.
    let running = setup.call(&origin());
    std::thread::sleep(std::time::Duration::from_millis(300));
    fs::write(&installed, "new").unwrap();
    assert_eq!(fs::read(&installed).unwrap(), b"new");
    if cfg!(windows) {
        assert!(fs::write(setup.helper(), "new").is_err(), "the running one is locked");
    }
    assert!(running.end().is_empty());
}
