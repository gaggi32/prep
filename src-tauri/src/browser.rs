//! The connection to the browser extension: what it may ask, and the answers
//! (docs/EXTENSION.md, "Protocol"). The helper passes its messages on.
//!
//! An extension can say hello, ask to be approved, send files, stop its own
//! transfers, have Web imports shown, and have Claude plan a search and choose
//! from what it found (ask.rs). There is no message for anything else: no paths, packs, settings
//! or runs.

use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::prelude::{Engine as _, BASE64_STANDARD};
use prep_bridge::{extension_id, read_frame, write_frame, Greeting, BRIDGE_VERSION};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value as Json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncWrite};
use uuid::Uuid;

use crate::ask::{Asks, Question as Asked, Reply};
use crate::imports::{hex, Begin, Begun, Code, Store, MAX_CHUNK, MAX_OPEN, MAX_STORE};
use crate::materials;
use crate::packs::{MAX_READ, MAX_SOURCES};
use crate::settings::is_version;

/// The protocols this Prep speaks, oldest and newest.
pub const PROTOCOLS: (u32, u32) = (1, 1);
const FEATURES: &[&str] = &["resume", "test", "find"];
/// The oldest extension that works with this Prep.
const MIN_EXTENSION: &str = "0.1.0";
/// How long the question in Prep waits for an answer.
const ASK_LIMIT: Duration = Duration::from_secs(120);

/// What the connection needs of the app. The tests have their own.
pub trait Host: Send + Sync + 'static {
    fn store(&self) -> &Store;
    fn conn(&self) -> &Mutex<Connection>;
    /// Whether an extension of this id is one of ours.
    fn knows(&self, extension: &str) -> bool;
    /// Ask the user, and wait for the answer.
    fn approve(&self, extension: &str) -> Result<bool, Code>;
    /// Show Web imports.
    fn show(&self);
    fn asks(&self) -> &Asks;
    /// Let Claude answer, until `stop` says so.
    fn claude(&self, question: &Asked, stop: &dyn Fn() -> bool) -> Result<Reply, Code>;
    /// A file came in; `test` when it was the guide's.
    fn received(&self, pairing: &str, test: bool);
    /// The version in the folder of the direct install, if there is one.
    fn installed(&self) -> Option<String>;
    /// An approved extension of this version connected.
    fn connected(&self, pairing: &str, version: &str);
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
enum Request {
    Hello {
        /// For the helper: it may start Prep.
        #[serde(default, rename = "start")]
        _start: bool,
        ext: String,
        protocols: (u32, u32),
        features: Vec<String>,
        #[serde(default)]
        pairing: Option<String>,
    },
    Pair {},
    Begin(Begin),
    Chunk { transfer: Uuid, offset: u64, data: String },
    Commit { transfer: Uuid },
    Cancel { transfer: Uuid },
    Show {},
    Ask { question: Asked },
    Answer { ask: Uuid },
    StopAsk { ask: Uuid },
}

/// The newest protocol both speak, or who has to be updated.
fn agree(theirs: (u32, u32)) -> Result<u32, Code> {
    if theirs.0 > theirs.1 {
        return Err("bad_message");
    }
    if theirs.0 > PROTOCOLS.1 {
        return Err("update_prep");
    }
    if theirs.1 < PROTOCOLS.0 {
        return Err("update_extension");
    }
    Ok(theirs.1.min(PROTOCOLS.1))
}

fn hash(secret: &str) -> String {
    hex(&Sha256::digest(secret))
}

/// A browser that may send files.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pairing {
    pub id: String,
    pub extension: String,
    /// Milliseconds since 1970.
    pub at: i64,
    pub version: Option<String>,
    pub seen_at: Option<i64>,
    /// Its test file arrived: only then it counts as connected.
    pub tested_at: Option<i64>,
}

const NOW: &str = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/// It connected, with this version.
pub fn note_seen(conn: &Mutex<Connection>, id: &str, version: &str) {
    if let Ok(conn) = conn.lock() {
        let sql = format!("UPDATE pairings SET version = ?2, seen_at = {NOW} WHERE id = ?1");
        let _ = conn.execute(&sql, [id, version]);
    }
}

/// Its test file arrived.
pub fn note_tested(conn: &Mutex<Connection>, id: &str) {
    if let Ok(conn) = conn.lock() {
        let _ = conn.execute(&format!("UPDATE pairings SET tested_at = {NOW} WHERE id = ?1"), [id]);
    }
}

pub fn pairings(conn: &Mutex<Connection>) -> Result<Vec<Pairing>, String> {
    let conn = conn.lock().map_err(|_| "Database lock poisoned")?;
    let read = || {
        let mut rows = conn.prepare("SELECT id, extension, at, version, seen_at, tested_at FROM pairings ORDER BY at")?;
        let found = rows.query_map([], |r| {
            Ok(Pairing {
                id: r.get(0)?,
                extension: r.get(1)?,
                at: r.get(2)?,
                version: r.get(3)?,
                seen_at: r.get(4)?,
                tested_at: r.get(5)?,
            })
        })?;
        found.collect::<rusqlite::Result<Vec<_>>>()
    };
    read().map_err(|e| e.to_string())
}

/// Disconnect a browser. A connection it has open can't do anything more.
pub fn unpair(conn: &Mutex<Connection>, store: &Store, id: &str) -> Result<(), String> {
    let removed = conn.lock().map_err(|_| "Database lock poisoned")?.execute("DELETE FROM pairings WHERE id = ?1", [id]);
    removed.map_err(|e| e.to_string())?;
    store.cancel_all(id).map_err(|_| "Could not delete its unfinished files.".to_string())
}

/// One connection.
struct Session<H> {
    host: Arc<H>,
    extension: String,
    version: Option<String>,
    pairing: Option<String>,
}

impl<H: Host> Session<H> {
    fn find(&self, secret: &str) -> Result<Option<String>, Code> {
        let conn = self.host.conn().lock().map_err(|_| "internal")?;
        conn.query_row(
            "SELECT id FROM pairings WHERE secret_hash = ?1 AND extension = ?2",
            [hash(secret).as_str(), &self.extension],
            |r| r.get(0),
        )
        .optional()
        .map_err(|_| "internal")
    }

    /// Its pairing. Looked up each time: it may have been disconnected since.
    fn paired(&self) -> Result<&str, Code> {
        let id = self.pairing.as_deref().ok_or("not_paired")?;
        let conn = self.host.conn().lock().map_err(|_| "internal")?;
        let there = conn.query_row("SELECT 1 FROM pairings WHERE id = ?1", [id], |_| Ok(())).optional();
        there.map_err(|_| "internal")?.map(|()| id).ok_or("not_paired")
    }

    fn pair(&mut self) -> Result<Json, Code> {
        let version = self.version.clone().ok_or("bad_message")?;
        if self.paired().is_ok() {
            return Err("bad_message");
        }
        if !self.host.approve(&self.extension)? {
            return Err("denied");
        }
        let id = Uuid::new_v4().to_string();
        // Two of them: 244 random bits.
        let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        self.host
            .conn()
            .lock()
            .map_err(|_| "internal")?
            .execute(
                "INSERT INTO pairings (id, extension, secret_hash, at)
                 VALUES (?1, ?2, ?3, CAST(unixepoch('subsec') * 1000 AS INTEGER))",
                params![id, self.extension, hash(&secret)],
            )
            .map_err(|_| "internal")?;
        self.host.connected(&id, &version);
        self.pairing = Some(id);
        Ok(json!({ "pairing": secret }))
    }

    fn answer(&mut self, request: Request) -> Result<Json, Code> {
        let store = self.host.store();
        match request {
            Request::Hello { ext, protocols, features, pairing, .. } => {
                let fits = features.len() <= 50 && features.iter().all(|f| f.len() <= 50);
                if self.version.is_some() || !is_version(&ext) || !fits || pairing.as_ref().is_some_and(|p| p.len() > 200) {
                    return Err("bad_message");
                }
                let protocol = agree(protocols)?;
                self.pairing = pairing.map(|secret| self.find(&secret)).transpose()?.flatten();
                if let Some(id) = &self.pairing {
                    self.host.connected(id, &ext);
                }
                self.version = Some(ext);
                Ok(json!({
                    "app": env!("CARGO_PKG_VERSION"),
                    "protocol": protocol,
                    "features": FEATURES,
                    "limits": {
                        "file": MAX_READ,
                        "chunk": MAX_CHUNK,
                        "open": MAX_OPEN,
                        "store": MAX_STORE,
                        "used": store.used()?,
                        "sources": MAX_SOURCES,
                    },
                    "types": materials::TYPES,
                    "paired": self.pairing.is_some(),
                    "minExt": MIN_EXTENSION,
                    "installed": self.host.installed(),
                }))
            }
            Request::Pair {} => self.pair(),
            Request::Begin(begin) => Ok(match store.begin(self.paired()?, begin)? {
                Begun::At(offset) => json!({ "offset": offset }),
                Begun::Done(item) => json!({ "done": item }),
            }),
            Request::Chunk { transfer, offset, data } => {
                let pairing = self.paired()?;
                let data = BASE64_STANDARD.decode(data).map_err(|_| "bad_message")?;
                Ok(json!({ "offset": store.chunk(pairing, &transfer, offset, &data)? }))
            }
            Request::Commit { transfer } => {
                let pairing = self.paired()?;
                let done = store.commit(pairing, &transfer)?;
                self.host.received(pairing, done.test);
                Ok(json!({ "item": done.item, "duplicate": done.duplicate }))
            }
            Request::Cancel { transfer } => store.cancel(self.paired()?, &transfer).map(|()| json!({})),
            Request::Show {} => {
                self.paired()?;
                self.host.show();
                Ok(json!({}))
            }
            Request::Ask { question } => {
                let pairing = self.paired()?;
                let host = self.host.clone();
                let id = self.host.asks().start(pairing, move |stop| host.claude(&question, stop))?;
                Ok(json!({ "ask": id }))
            }
            Request::Answer { ask } => {
                let reply = self.host.asks().result(self.paired()?, &ask)?;
                Ok(json!({ "reply": reply }))
            }
            Request::StopAsk { ask } => {
                self.host.asks().stop(self.paired()?, &ask);
                Ok(json!({}))
            }
        }
    }

    /// The answer to a frame, and whether the connection goes on after it.
    fn handle(&mut self, frame: &[u8]) -> (Json, bool) {
        let parsed = serde_json::from_slice::<Map<String, Json>>(frame).ok().and_then(|mut message| {
            let version = message.remove("v")?.as_u64()?;
            let id = Uuid::parse_str(message.remove("id")?.as_str()?).ok()?;
            Some((version, id, message))
        });
        // Without an id, there is nothing to answer to.
        let Some((version, id, message)) = parsed else {
            return (json!({ "v": 1, "id": "", "ok": false, "code": "bad_message" }), false);
        };
        let is_hello = message.get("type").is_some_and(|t| t == "hello");
        let done = if version != 1 {
            Err("unsupported_version")
        } else if self.version.is_none() && !is_hello {
            Err("bad_message")
        } else {
            serde_json::from_value(Json::Object(message)).map_err(|_| "bad_message").and_then(|r| self.answer(r))
        };
        let go_on = self.version.is_some();
        let mut answer = json!({ "v": 1, "id": id, "ok": done.is_ok() });
        match done {
            Ok(fields) => {
                if let Json::Object(fields) = fields {
                    answer.as_object_mut().expect("made above").extend(fields);
                }
            }
            Err(code) => answer["code"] = code.into(),
        }
        (answer, go_on)
    }
}

/// Serve one connection until it ends.
pub async fn serve<H: Host>(mut stream: impl AsyncRead + AsyncWrite + Unpin, host: Arc<H>) -> std::io::Result<()> {
    // The helper says who calls at once.
    let first = tokio::time::timeout(Duration::from_secs(10), read_frame(&mut stream)).await??;
    let greeting = first.and_then(|frame| serde_json::from_slice::<Greeting>(&frame).ok());
    let Some(greeting) = greeting.filter(|g| g.bridge == BRIDGE_VERSION) else { return Ok(()) };
    let Some(extension) = extension_id(&greeting.origin).filter(|id| host.knows(id)) else { return Ok(()) };
    let mut session = Session { extension: extension.into(), host, version: None, pairing: None };
    while let Some(frame) = read_frame(&mut stream).await? {
        // It reads and writes files, and a question waits for the user.
        let (back, answer, go_on) = tauri::async_runtime::spawn_blocking(move || {
            let (answer, go_on) = session.handle(&frame);
            (session, answer, go_on)
        })
        .await
        .map_err(std::io::Error::other)?;
        session = back;
        write_frame(&mut stream, answer.to_string().as_bytes()).await?;
        if !go_on {
            break;
        }
    }
    Ok(())
}

/// The question whether an extension may connect: one at a time.
#[derive(Default)]
pub struct Approvals(Mutex<Option<Waiting>>);

struct Waiting {
    question: Question,
    answer: mpsc::Sender<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Question {
    pub id: String,
    pub extension: String,
}

impl Approvals {
    /// Ask, with `show` to put the question on the screen, and wait.
    pub fn ask(&self, extension: &str, show: impl FnOnce()) -> Result<bool, Code> {
        self.ask_for(extension, show, ASK_LIMIT)
    }

    fn ask_for(&self, extension: &str, show: impl FnOnce(), limit: Duration) -> Result<bool, Code> {
        let (tx, rx) = mpsc::channel();
        {
            let mut waiting = self.0.lock().map_err(|_| "internal")?;
            if waiting.is_some() {
                return Err("busy");
            }
            let question = Question { id: Uuid::new_v4().to_string(), extension: extension.into() };
            *waiting = Some(Waiting { question, answer: tx });
        }
        show();
        let answer = rx.recv_timeout(limit);
        // Too late now for an answer.
        *self.0.lock().map_err(|_| "internal")? = None;
        match answer {
            Ok(yes) => Ok(yes),
            Err(RecvTimeoutError::Timeout) => Err("timeout"),
            Err(RecvTimeoutError::Disconnected) => Err("internal"),
        }
    }

    pub fn question(&self) -> Option<Question> {
        self.0.lock().ok()?.as_ref().map(|w| w.question.clone())
    }

    /// `id` says which question the user saw.
    pub fn answer(&self, id: &str, yes: bool) -> Result<(), String> {
        let waiting = self.0.lock().map_err(|_| "Lock poisoned")?;
        let waiting = waiting.as_ref().filter(|w| w.question.id == id);
        waiting.and_then(|w| w.answer.send(yes).ok()).ok_or_else(|| "The browser isn't waiting any more. Connect again there.".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::imports::tests::{begin, Test};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use tokio::io::DuplexStream;

    const ID: &str = "abcdefghijklmnopabcdefghijklmnop";

    struct App {
        test: Test,
        yes: AtomicBool,
        asked: AtomicUsize,
        shown: AtomicUsize,
        tests: AtomicUsize,
        asks: Asks,
    }

    impl Host for App {
        fn store(&self) -> &Store {
            &self.test.store
        }
        fn conn(&self) -> &Mutex<Connection> {
            self.test.store.conn()
        }
        fn knows(&self, extension: &str) -> bool {
            extension == ID
        }
        fn approve(&self, _: &str) -> Result<bool, Code> {
            self.asked.fetch_add(1, Ordering::SeqCst);
            Ok(self.yes.load(Ordering::SeqCst))
        }
        fn show(&self) {
            self.shown.fetch_add(1, Ordering::SeqCst);
        }
        fn asks(&self) -> &Asks {
            &self.asks
        }
        fn claude(&self, _: &Asked, _: &dyn Fn() -> bool) -> Result<Reply, Code> {
            if self.yes.load(Ordering::SeqCst) { Ok(crate::ask::tests::reply("Done.")) } else { Err("claude_limit") }
        }
        fn received(&self, pairing: &str, test: bool) {
            if test {
                note_tested(self.conn(), pairing);
            }
            self.tests.fetch_add(test.into(), Ordering::SeqCst);
        }
        fn installed(&self) -> Option<String> {
            Some("0.2.0".into())
        }
        fn connected(&self, pairing: &str, version: &str) {
            note_seen(self.conn(), pairing, version);
        }
    }

    fn app() -> Arc<App> {
        let zero = AtomicUsize::default;
        Arc::new(App { test: Test::new(), yes: true.into(), asked: zero(), shown: zero(), tests: zero(), asks: Asks::default() })
    }

    struct Client(DuplexStream);

    impl Client {
        async fn new(app: &Arc<App>, origin: &str) -> Self {
            let (ours, theirs) = tokio::io::duplex(64 * 1024);
            tokio::spawn(serve(theirs, app.clone()));
            let mut client = Self(ours);
            client.send(&json!({ "bridge": BRIDGE_VERSION, "origin": origin })).await;
            client
        }

        async fn ours(app: &Arc<App>) -> Self {
            Self::new(app, &format!("chrome-extension://{ID}/")).await
        }

        async fn send(&mut self, message: &Json) {
            // It may have hung up.
            let _ = write_frame(&mut self.0, message.to_string().as_bytes()).await;
        }

        /// None when the connection was closed instead.
        async fn raw(&mut self, message: &Json) -> Option<Json> {
            self.send(message).await;
            let frame = read_frame(&mut self.0).await.ok().flatten()?;
            Some(serde_json::from_slice(&frame).unwrap())
        }

        async fn ask(&mut self, mut message: Json) -> Json {
            let id = Uuid::new_v4().to_string();
            message["v"] = 1.into();
            message["id"] = id.clone().into();
            let answer = self.raw(&message).await.unwrap();
            assert_eq!(answer["id"], json!(id));
            answer
        }

        async fn code(&mut self, message: Json) -> String {
            let answer = self.ask(message).await;
            assert_eq!(answer["ok"], false, "{answer}");
            answer["code"].as_str().unwrap().into()
        }
    }

    fn hello(pairing: Option<&Json>) -> Json {
        let mut hello = json!({ "type": "hello", "ext": "0.1.0", "protocols": [1, 1], "features": [] });
        if let Some(pairing) = pairing {
            hello["pairing"] = pairing.clone();
        }
        hello
    }

    fn begin_message(begin: &Begin) -> Json {
        let mut message = serde_json::to_value(begin).unwrap();
        message["type"] = "begin".into();
        message
    }

    #[tokio::test]
    async fn a_file_goes_from_hello_to_the_list() {
        let app = app();
        let mut c = Client::ours(&app).await;
        let h = c.ask(hello(None)).await;
        assert_eq!((&h["paired"], &h["protocol"]), (&json!(false), &json!(1)));
        assert_eq!(h["limits"]["sources"], json!(MAX_SOURCES));
        assert_eq!(h["types"], json!(materials::TYPES));
        assert_eq!(h["installed"], "0.2.0");

        let file = begin("Velo.md", "md", "Räder".as_bytes());
        assert_eq!(c.code(begin_message(&file)).await, "not_paired");
        assert_eq!(c.code(json!({ "type": "show" })).await, "not_paired");
        let secret = c.ask(json!({ "type": "pair" })).await["pairing"].clone();
        assert_eq!(c.code(json!({ "type": "pair" })).await, "bad_message", "once is enough");

        assert_eq!(c.ask(begin_message(&file)).await["offset"], 0);
        let data = BASE64_STANDARD.encode("Räder");
        let chunk = json!({ "type": "chunk", "transfer": file.transfer, "offset": 0, "data": data });
        assert_eq!(c.ask(chunk).await["offset"], 6);
        let commit = json!({ "type": "commit", "transfer": file.transfer });
        let done = c.ask(commit).await;
        assert_eq!(done["duplicate"], false);
        assert_eq!(c.ask(begin_message(&file)).await["done"], done["item"]);
        assert_eq!(c.ask(json!({ "type": "show" })).await["ok"], true);
        assert_eq!(app.store().list().unwrap()[0].name, "Velo.md");
        assert_eq!(pairings(app.conn()).unwrap()[0].tested_at, None, "only the test file counts");
        assert_eq!((app.shown.load(Ordering::SeqCst), app.asked.load(Ordering::SeqCst)), (1, 1));

        // Its secret is enough next time, and only its hash is kept.
        assert_eq!(Client::ours(&app).await.ask(hello(Some(&secret))).await["paired"], true);
        assert_eq!(Client::ours(&app).await.ask(hello(Some(&json!("x")))).await["paired"], false);
        let kept: String =
            app.conn().lock().unwrap().query_row("SELECT secret_hash FROM pairings", [], |r| r.get(0)).unwrap();
        assert_eq!(kept, hash(secret.as_str().unwrap()));

        // Disconnected, also the connection that is open.
        let id = pairings(app.conn()).unwrap()[0].id.clone();
        unpair(app.conn(), app.store(), &id).unwrap();
        assert_eq!(c.code(json!({ "type": "show" })).await, "not_paired");
        assert_eq!(Client::ours(&app).await.ask(hello(Some(&secret))).await["paired"], false);
        assert_eq!(app.store().list().unwrap().len(), 1, "what came stays");
    }

    #[tokio::test]
    async fn the_test_file_is_reported_as_one() {
        let app = app();
        let mut c = Client::ours(&app).await;
        c.ask(hello(None)).await;
        c.ask(json!({ "type": "pair" })).await;
        let file = Begin { test: true, ..begin("test.txt", "txt", b"hello") };
        c.ask(begin_message(&file)).await;
        let data = BASE64_STANDARD.encode("hello");
        c.ask(json!({ "type": "chunk", "transfer": file.transfer, "offset": 0, "data": data })).await;
        c.ask(json!({ "type": "commit", "transfer": file.transfer })).await;
        assert_eq!(app.tests.load(Ordering::SeqCst), 1);
        let found = pairings(app.conn()).unwrap().remove(0);
        assert_eq!(found.version.as_deref(), Some("0.1.0"));
        assert!(found.tested_at >= found.seen_at && found.seen_at.is_some());
        assert!(app.store().list().unwrap().is_empty());
    }

    #[tokio::test]
    async fn claude_answers_only_an_approved_browser() {
        let app = app();
        let mut c = Client::ours(&app).await;
        let h = c.ask(hello(None)).await;
        assert!(h["features"].as_array().unwrap().contains(&json!("find")));
        let question = json!({ "type": "ask", "question": crate::ask::tests::question() });
        assert_eq!(c.code(question.clone()).await, "not_paired");
        c.ask(json!({ "type": "pair" })).await;
        let answer = loop {
            let id = c.ask(question.clone()).await["ask"].clone();
            let mut found = c.ask(json!({ "type": "answer", "ask": id })).await;
            while found["ok"] == true && found["reply"].is_null() {
                tokio::time::sleep(Duration::from_millis(10)).await;
                found = c.ask(json!({ "type": "answer", "ask": id })).await;
            }
            break found;
        };
        assert_eq!(answer["reply"], json!({ "kind": "choose", "include": [1] }));

        app.yes.store(false, Ordering::SeqCst);
        let id = c.ask(question.clone()).await["ask"].clone();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(c.code(json!({ "type": "answer", "ask": id })).await, "claude_limit");
        assert_eq!(c.ask(json!({ "type": "stopAsk", "ask": id })).await["ok"], true);
        assert_eq!(c.code(json!({ "type": "answer", "ask": Uuid::new_v4() })).await, "cancelled");
        for wrong in [json!({ "type": "ask", "prompt": "x" }), json!({ "type": "ask", "question": { "text": "x" } })] {
            assert_eq!(c.code(wrong).await, "bad_message");
        }
    }

    #[tokio::test]
    async fn strangers_and_the_denied_get_nothing() {
        let app = app();
        for origin in [format!("chrome-extension://{}/", "a".repeat(32)), "https://school.example/".into()] {
            let mut c = Client::new(&app, &origin).await;
            let mut message = hello(None);
            message["v"] = 1.into();
            message["id"] = Uuid::new_v4().to_string().into();
            assert_eq!(c.raw(&message).await, None, "{origin}");
        }
        app.yes.store(false, Ordering::SeqCst);
        let mut c = Client::ours(&app).await;
        c.ask(hello(None)).await;
        assert_eq!(c.code(json!({ "type": "pair" })).await, "denied");
        assert_eq!(c.code(json!({ "type": "show" })).await, "not_paired");
        assert!(pairings(app.conn()).unwrap().is_empty());
    }

    #[tokio::test]
    async fn only_whole_and_known_messages_are_taken() {
        let app = app();
        let mut c = Client::ours(&app).await;
        c.ask(hello(None)).await;
        c.ask(json!({ "type": "pair" })).await;
        let id = Uuid::new_v4();
        for wrong in [
            json!({ "type": "startRun" }),
            json!({ "type": "show", "path": "C:/x" }),
            json!({ "type": "pair", "x": 1 }),
            json!({ "type": "commit", "transfer": "../x" }),
            json!({ "type": "commit" }),
            json!({ "type": "chunk", "transfer": id, "offset": -1, "data": "" }),
            json!({ "type": "chunk", "transfer": id, "offset": 0, "data": "not base64!" }),
            json!({}),
            hello(None),
        ] {
            assert_eq!(c.code(wrong.clone()).await, "bad_message", "{wrong}");
        }
        let mut more = begin_message(&begin("a.txt", "txt", b"x"));
        more["path"] = "C:/x".into();
        assert_eq!(c.code(more).await, "bad_message");
        let newer = c.raw(&json!({ "v": 2, "id": id, "type": "show" })).await.unwrap();
        assert_eq!(newer["code"], "unsupported_version");
        // Without an id the connection ends.
        assert_eq!(c.raw(&json!([1])).await.unwrap()["code"], "bad_message");
        assert_eq!(c.raw(&json!({})).await, None);
        // And so it does when something else than hello comes first.
        let mut c = Client::ours(&app).await;
        assert_eq!(c.code(json!({ "type": "show" })).await, "bad_message");
        assert_eq!(c.raw(&json!({})).await, None);
    }

    #[tokio::test]
    async fn versions_that_dont_fit_say_what_to_update() {
        assert_eq!(agree((1, 1)), Ok(1));
        assert_eq!(agree((1, 9)), Ok(1));
        assert_eq!(agree((0, 0)), Err("update_extension"));
        assert_eq!(agree((2, 3)), Err("update_prep"));
        assert_eq!(agree((2, 1)), Err("bad_message"));
        let app = app();
        let mut newer = hello(None);
        newer["protocols"] = json!([2, 3]);
        assert_eq!(Client::ours(&app).await.code(newer).await, "update_prep");
        let mut odd = hello(None);
        odd["ext"] = "1.0; rm".into();
        assert_eq!(Client::ours(&app).await.code(odd).await, "bad_message");
    }

    #[test]
    fn a_question_waits_for_its_own_answer_only_so_long() {
        let approvals = Approvals::default();
        let long = Duration::from_secs(10);
        for yes in [true, false] {
            let said = approvals.ask_for(
                ID,
                || {
                    assert_eq!(approvals.ask_for(ID, || (), long), Err("busy"));
                    assert!(approvals.answer("another", true).is_err());
                    approvals.answer(&approvals.question().unwrap().id, yes).unwrap();
                },
                long,
            );
            assert_eq!((said, approvals.question()), (Ok(yes), None));
        }
        let mut old = String::new();
        let late = approvals.ask_for(ID, || old = approvals.question().unwrap().id, Duration::from_millis(10));
        assert_eq!(late, Err("timeout"));
        assert!(approvals.answer(&old, true).is_err());
    }
}
