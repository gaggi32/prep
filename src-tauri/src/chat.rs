//! Questions about a pack (docs/RUNNER.md §10). Each is one start of Claude
//! Code in the pack's folder that can only read, so it may go on beside a run.
//!
//! The conversation is what is in `chat_messages`. Claude's session only saves
//! it from reading everything again: a question takes the session out of the
//! database, and only a finished answer puts it back. After anything else the
//! next question starts a new one with the conversation so far in its text
//! (`fresh_prompt`).
//!
//! Locks: a question starts under `packs_lock`, so a pack that is being
//! deleted or moved gets none. Answering never takes that lock, so whoever
//! holds it may wait for the answers to end ([`Chats::end`]). Claude's folder
//! is the pack's, and Windows doesn't move or delete a folder in use.

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;

use crate::claude::{self, ChatArgs, Limits, Session};
use crate::packs::{self, locked, now, sql};
use crate::progress::{Outcome, Watch};
use crate::settings::Settings;
use crate::{db_conn, AppState, MAIN};

/// Answers at the same time, in different chats.
const MAX_LIVE: usize = 3;
/// How often the window gets the answer so far.
const SHOW_EVERY: Duration = Duration::from_millis(90);
/// How long to wait for Claude to be gone.
const END_WAIT: Duration = Duration::from_secs(5);
const LIMITS: Limits =
    Limits { stall: Duration::from_secs(180), total: Duration::from_secs(900), exit: Duration::from_secs(10) };

const MAX_QUESTION: usize = 20_000;
const MAX_CONTEXT: usize = 20_000;
const MAX_PROMPT: usize = 400_000;
const MAX_ANSWER: usize = 400_000;
const MAX_TITLE: usize = 60;

pub const DONE: &str = "done";
pub const STOPPED: &str = "stopped";
pub const FAILED: &str = "failed";

// ---- the conversations -------------------------------------------------------------

/// A question, with the texts for Claude from src/lib/chat/prompts.ts.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Question {
    pub pack_id: String,
    /// None starts a new chat.
    pub chat_id: Option<String>,
    /// Ask this question of the chat again, perhaps changed: it and all that
    /// came after it go.
    pub replace: Option<i64>,
    /// As the user wrote it.
    pub text: String,
    /// What it is about, for the window to show again.
    pub context: String,
    pub prompt: String,
    /// Instead of `prompt` for a new session: with the conversation so far.
    pub fresh_prompt: String,
    pub system: String,
}

impl Question {
    fn check(&self) -> Result<(), String> {
        if self.text.trim().is_empty() {
            return Err("Write a question first.".into());
        }
        let fits = self.text.len() <= MAX_QUESTION
            && self.context.len() <= MAX_CONTEXT
            && [&self.prompt, &self.fresh_prompt, &self.system]
                .into_iter()
                .all(|t| !t.trim().is_empty() && t.len() <= MAX_PROMPT);
        if fits { Ok(()) } else { Err("That question is too long.".into()) }
    }
}

fn title_of(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match flat.char_indices().nth(MAX_TITLE) {
        Some((cut, _)) => format!("{}…", flat[..cut].trim_end()),
        None => flat,
    }
}

const GONE: &str = "This chat isn't there any more.";

/// Write a question down. Returns its chat, and the session to go on with.
fn add_question(conn: &Mutex<Connection>, q: &Question) -> Result<(String, Option<String>), String> {
    q.check()?;
    let now = now(conn)?;
    let mut guard = locked(conn)?;
    let tx = sql(guard.transaction())?;
    let (chat, mut session) = match &q.chat_id {
        Some(id) => {
            let found: Option<Option<String>> = sql(tx
                .query_row("SELECT session_id FROM chats WHERE id = ?1 AND pack_id = ?2", [id, &q.pack_id], |r| r.get(0))
                .optional())?;
            (id.clone(), found.ok_or(GONE)?)
        }
        None => {
            let id = Uuid::new_v4().to_string();
            sql(tx.execute(
                "INSERT INTO chats (id, pack_id, title, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
                params![id, q.pack_id, title_of(&q.text), now],
            ))?;
            (id, None)
        }
    };
    if let Some(message) = q.replace {
        let old: Option<String> = sql(tx
            .query_row(
                "SELECT text FROM chat_messages WHERE id = ?1 AND chat_id = ?2 AND role = 'user'",
                params![message, chat],
                |r| r.get(0),
            )
            .optional())?;
        let old = old.ok_or("That question isn't there any more.")?;
        sql(tx.execute("DELETE FROM chat_messages WHERE chat_id = ?1 AND id >= ?2", params![chat, message]))?;
        // The chat is named after its first question, unless the user renamed it.
        sql(tx.execute(
            "UPDATE chats SET title = ?2 WHERE id = ?1 AND title = ?3
                AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE chat_id = ?1)",
            params![chat, title_of(&q.text), title_of(&old)],
        ))?;
        // The session remembers what was just taken out.
        session = None;
    }
    sql(tx.execute(
        "INSERT INTO chat_messages (chat_id, role, text, context, status, at) VALUES (?1, 'user', ?2, ?3, 'done', ?4)",
        params![chat, q.text.trim(), q.context, now],
    ))?;
    sql(tx.execute("UPDATE chats SET session_id = NULL, updated_at = ?2 WHERE id = ?1", params![chat, now]))?;
    sql(tx.commit())?;
    // It becomes an argument.
    Ok((chat, session.filter(|s| Uuid::try_parse(s).is_ok())))
}

/// How a question was answered.
#[derive(Debug, Default, PartialEq)]
struct Reply {
    text: String,
    status: &'static str,
    error: Option<String>,
    wait_until: Option<i64>,
    model: Option<String>,
    /// To go on with; only after a finished answer.
    session: Option<String>,
}

impl Reply {
    fn failed(why: impl Into<String>) -> Self {
        Self { status: FAILED, error: Some(why.into()), ..Self::default() }
    }

    fn of(text: String, outcome: Outcome) -> Self {
        match outcome {
            Outcome::Done if text.is_empty() => Self::failed("Claude gave no answer. Try again."),
            Outcome::Done => Self { text, status: DONE, ..Self::default() },
            Outcome::Cancelled => Self { text, status: STOPPED, ..Self::default() },
            Outcome::Limit(until) => Self {
                text,
                wait_until: Some(until),
                ..Self::failed("Your Claude limit is used up for now.")
            },
            Outcome::Failed(why) | Outcome::NoModel(why) => Self { text, ..Self::failed(why) },
            Outcome::NoSession => Self::failed("Claude Code could not find this conversation. Try again."),
        }
    }
}

/// Write an answer down, unless its chat was deleted meanwhile.
fn add_reply(conn: &Mutex<Connection>, chat: &str, reply: &Reply) -> Result<(), String> {
    let now = now(conn)?;
    let mut guard = locked(conn)?;
    let tx = sql(guard.transaction())?;
    let there = sql(tx.execute(
        "UPDATE chats SET session_id = ?2, updated_at = ?3 WHERE id = ?1",
        params![chat, reply.session, now],
    ))?;
    if there > 0 {
        sql(tx.execute(
            "INSERT INTO chat_messages (chat_id, role, text, status, error, wait_until, model, at)
             VALUES (?1, 'assistant', ?2, ?3, ?4, ?5, ?6, ?7)",
            params![chat, reply.text, reply.status, reply.error, reply.wait_until, reply.model, now],
        ))?;
    }
    sql(tx.commit())
}

pub fn rename(conn: &Mutex<Connection>, chat: &str, title: &str) -> Result<(), String> {
    let title = title_of(title);
    if title.is_empty() {
        return Err("A chat needs a name.".into());
    }
    let n = sql(locked(conn)?.execute("UPDATE chats SET title = ?2 WHERE id = ?1", [chat, &title]))?;
    if n > 0 { Ok(()) } else { Err(GONE.into()) }
}

/// Its answer must have ended ([`Chats::end`]).
pub fn delete(conn: &Mutex<Connection>, chat: &str) -> Result<(), String> {
    sql(locked(conn)?.execute("DELETE FROM chats WHERE id = ?1", [chat]))?;
    Ok(())
}

// ---- the answer so far -------------------------------------------------------------

/// Puts an answer together from the stream: blocks that are finished, and the
/// one being written.
#[derive(Debug, Default)]
pub struct Answer {
    done: String,
    writing: String,
}

impl Answer {
    /// Take in one event. Returns whether a block was finished, which is worth
    /// showing at once.
    pub fn take(&mut self, event: &Json) -> bool {
        let str_at = |path: &str| event.pointer(path).and_then(Json::as_str).unwrap_or_default();
        match str_at("/type") {
            "stream_event" => {
                match str_at("/event/type") {
                    // Also when Claude Code asks again after an error: what
                    // came before will come again.
                    "message_start" => self.writing.clear(),
                    "content_block_delta" if str_at("/event/delta/type") == "text_delta" => {
                        let more = str_at("/event/delta/text");
                        if self.done.len() + self.writing.len() + more.len() <= MAX_ANSWER {
                            self.writing.push_str(more);
                        }
                    }
                    _ => {}
                }
                false
            }
            // Claude Code's own messages, like the one about the usage limit,
            // come as answers too.
            "assistant" if event.get("error").is_some_and(|e| !e.is_null()) || str_at("/message/model") == "<synthetic>" => {
                self.writing.clear();
                false
            }
            "assistant" => {
                let blocks = event.pointer("/message/content").and_then(Json::as_array).map_or(&[][..], Vec::as_slice);
                let mut any = false;
                for block in blocks.iter().filter(|b| b.get("type").and_then(Json::as_str) == Some("text")) {
                    let text = block.get("text").and_then(Json::as_str).unwrap_or_default().trim();
                    if !text.is_empty() && self.done.len() + text.len() <= MAX_ANSWER {
                        if !self.done.is_empty() {
                            self.done.push_str("\n\n");
                        }
                        self.done.push_str(text);
                    }
                    self.writing.clear();
                    any = true;
                }
                any
            }
            _ => false,
        }
    }

    pub fn text(&self) -> String {
        let gap = if self.done.is_empty() || self.writing.is_empty() { "" } else { "\n\n" };
        format!("{}{gap}{}", self.done, self.writing).trim().to_owned()
    }
}

// ---- answering ---------------------------------------------------------------------

/// An answer being written, as the window sees it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Live {
    pub chat_id: String,
    pub pack_id: String,
    pub text: String,
    /// What Claude is reading, or "".
    pub step: String,
    /// Milliseconds since 1970.
    pub started_at: u64,
}

/// "chat-progress". Without `live` the answer has ended and is in the database.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Update<'a> {
    chat_id: &'a str,
    live: Option<&'a Live>,
}

struct Slot {
    live: Live,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct Chats {
    /// By chat.
    slots: Mutex<HashMap<String, Slot>>,
    /// The program whose version was looked at and is fine.
    checked: Mutex<Option<PathBuf>>,
    quitting: AtomicBool,
}

/// Which answers [`Chats::end`] ends.
pub enum Which<'a> {
    Chat(&'a str),
    Pack(&'a str),
    All,
}

impl Chats {
    pub fn live(&self) -> Vec<Live> {
        self.slots.lock().unwrap().values().map(|s| s.live.clone()).collect()
    }

    /// Stop an answer. What there is of it is kept.
    pub fn stop(&self, chat: &str) {
        if let Some(slot) = self.slots.lock().unwrap().get(chat) {
            slot.stop.store(true, Ordering::SeqCst);
        }
    }

    /// Stop answers and wait until Claude is gone.
    pub fn end(&self, which: Which) -> Result<(), String> {
        let hit = |slot: &Slot| match which {
            Which::Chat(id) => slot.live.chat_id == id,
            Which::Pack(id) => slot.live.pack_id == id,
            Which::All => true,
        };
        let start = Instant::now();
        loop {
            let mut any = false;
            for slot in self.slots.lock().unwrap().values().filter(|s| hit(s)) {
                slot.stop.store(true, Ordering::SeqCst);
                any = true;
            }
            if !any {
                return Ok(());
            }
            if start.elapsed() > END_WAIT {
                return Err("Claude is still answering a question. Try again in a moment.".into());
            }
            thread::sleep(Duration::from_millis(50));
        }
    }

    /// Prep is ending.
    pub fn quit(&self) {
        self.quitting.store(true, Ordering::SeqCst);
        let _ = self.end(Which::All);
    }

    /// Whether another answer can start, in this chat or a new one.
    fn check_free(&self, chat: Option<&str>) -> Result<(), String> {
        let slots = self.slots.lock().unwrap();
        if chat.is_some_and(|id| slots.contains_key(id)) {
            return Err("Claude is still answering in this chat.".into());
        }
        if slots.len() >= MAX_LIVE {
            return Err("Claude is answering in other chats. Wait for one of them, or stop it.".into());
        }
        Ok(())
    }
}

fn unix() -> Duration {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default()
}

/// Where the system texts are while Claude answers.
fn texts_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path().app_data_dir().map(|d| d.join("chats")).map_err(|e| e.to_string())
}

/// At start: delete the texts that were in use when Prep ended.
pub fn tidy(app: &AppHandle) {
    let texts = texts_dir(app).ok().and_then(|dir| fs::read_dir(dir).ok());
    for text in texts.into_iter().flatten().flatten() {
        let _ = fs::remove_file(text.path());
    }
}

/// What answering a question needs.
struct Job {
    chat: String,
    pack: PathBuf,
    program: PathBuf,
    settings: Settings,
    system_file: PathBuf,
    prompt: String,
    fresh_prompt: String,
    session: Option<String>,
    stop: Arc<AtomicBool>,
}

/// Ask a question. Returns its chat; the answer comes as "chat-progress". The
/// caller holds `packs_lock`.
pub fn ask(app: &AppHandle, conn: &Mutex<Connection>, root: &Path, q: Question) -> Result<String, String> {
    let state = app.state::<AppState>();
    let chats = &state.chats;
    let pack = packs::pack_dir(conn, root, &q.pack_id)?;
    let settings = state.settings.lock().unwrap().clone();
    let program = claude::find(settings.claude_path.as_deref())
        .ok_or_else(|| format!("{} Look in Settings.", claude::NOT_FOUND))?;
    // Nothing else starts one meanwhile: that takes the lock the caller holds.
    chats.check_free(q.chat_id.as_deref())?;
    let dir = texts_dir(app)?;
    fs::create_dir_all(&dir).map_err(|e| format!("Could not write to {}: {e}", dir.display()))?;
    let system_file = dir.join(format!("{}.txt", Uuid::new_v4()));
    fs::write(&system_file, &q.system).map_err(|e| format!("Could not write to {}: {e}", dir.display()))?;

    let (chat, session) = match add_question(conn, &q) {
        Ok(added) => added,
        Err(e) => {
            let _ = fs::remove_file(&system_file);
            return Err(e);
        }
    };
    let stop = Arc::new(AtomicBool::new(false));
    let live = Live {
        chat_id: chat.clone(),
        pack_id: q.pack_id,
        text: String::new(),
        step: String::new(),
        started_at: unix().as_millis() as u64,
    };
    show(app, &live);
    chats.slots.lock().unwrap().insert(chat.clone(), Slot { live, stop: stop.clone() });
    let job = Job {
        chat: chat.clone(),
        pack,
        program,
        settings,
        system_file,
        prompt: q.prompt,
        fresh_prompt: q.fresh_prompt,
        session,
        stop,
    };
    let app = app.clone();
    thread::spawn(move || {
        let reply = answer(&app, &job).unwrap_or_else(Reply::failed);
        let _ = fs::remove_file(&job.system_file);
        if let Err(e) = add_reply(&db_conn(&app), &job.chat, &reply) {
            eprintln!("{e}");
        }
        // Last: whoever waits for this goes on now.
        let chats = &app.state::<AppState>().chats;
        chats.slots.lock().unwrap().remove(&job.chat);
        if !chats.quitting.load(Ordering::SeqCst) {
            let _ = app.emit_to(MAIN, "chat-progress", Update { chat_id: &job.chat, live: None });
        }
    });
    Ok(chat)
}

fn show(app: &AppHandle, live: &Live) {
    let _ = app.emit_to(MAIN, "chat-progress", Update { chat_id: &live.chat_id, live: Some(live) });
}

/// Keep the answer so far, and show it.
fn publish(app: &AppHandle, chat: &str, text: String, step: &str) {
    let chats = &app.state::<AppState>().chats;
    if chats.quitting.load(Ordering::SeqCst) {
        return;
    }
    let live = {
        let mut slots = chats.slots.lock().unwrap();
        let Some(slot) = slots.get_mut(chat) else { return };
        slot.live.text = text;
        slot.live.step = step.to_owned();
        slot.live.clone()
    };
    show(app, &live);
}

/// Let Claude answer; again without a session that is gone, and with another
/// model when the chosen one can't be used, as for a run.
fn answer(app: &AppHandle, job: &Job) -> Result<Reply, String> {
    let chats = &app.state::<AppState>().chats;
    if chats.checked.lock().unwrap().as_deref() != Some(job.program.as_path()) {
        claude::check_version(&job.program)?;
        *chats.checked.lock().unwrap() = Some(job.program.clone());
    }
    let mut resume = job.session.as_deref();
    let mut model = job.settings.chat_model.as_str();
    loop {
        if job.stop.load(Ordering::SeqCst) {
            return Ok(Reply::of(String::new(), Outcome::Cancelled));
        }
        let (watch, text, outcome) = attempt(app, job, model, resume)?;
        match outcome {
            Outcome::NoSession if resume.is_some() => resume = None,
            Outcome::NoModel(_) if model != claude::FALLBACK_MODEL => {
                model = claude::FALLBACK_MODEL;
                // That one has the question already.
                resume = None;
            }
            outcome => {
                let reply = Reply::of(text, outcome);
                let session = watch.session_id.filter(|_| reply.status == DONE);
                return Ok(Reply { session, model: watch.model, ..reply });
            }
        }
    }
}

/// Start Claude once.
fn attempt(app: &AppHandle, job: &Job, model: &str, resume: Option<&str>) -> Result<(Watch, String, Outcome), String> {
    let fresh = Uuid::new_v4().to_string();
    let (session, prompt) = match resume {
        Some(id) => (Session::Resume(id), &job.prompt),
        None => (Session::New(&fresh), &job.fresh_prompt),
    };
    let args = ChatArgs {
        model,
        effort: &job.settings.chat_effort,
        session,
        chat_id: &job.chat,
        system_file: &job.system_file,
    };
    let use_api_key = claude::use_env(job.settings.use_env_sign_in, &claude::env_sign_in())?;
    let mut cmd = claude::command(&job.program, &args.list(), use_api_key);
    cmd.current_dir(&job.pack);

    let mut watch = Watch::for_chat(&job.pack, use_api_key);
    let mut so_far = Answer::default();
    let mut shown = (String::new(), String::new());
    let mut shown_at = Instant::now();
    let ended = claude::run(cmd, prompt, &LIMITS, || job.stop.load(Ordering::SeqCst), |line| {
        let Ok(event) = serde_json::from_slice::<Json>(line) else { return Ok(false) };
        watch.take(&event, 0)?;
        let block_done = so_far.take(&event);
        let step_changed = watch.progress.step != shown.1;
        if block_done || step_changed || shown_at.elapsed() >= SHOW_EVERY {
            let now = (so_far.text(), watch.progress.step.clone());
            if now != shown {
                publish(app, &job.chat, now.0.clone(), &now.1);
                shown = now;
                shown_at = Instant::now();
            }
        }
        Ok(watch.has_result())
    })
    .map_err(|e| format!("Claude Code could not be started: {e}"))?;
    let outcome = watch.outcome(&ended, unix().as_secs() as i64);
    Ok((watch, so_far.text(), outcome))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::packs::tests::with_pack;
    use serde_json::json;

    const SESSION: &str = "4d723402-db5e-4899-9a97-77f52d9828df";

    fn question(pack: &str, chat: Option<&str>, text: &str) -> Question {
        Question {
            pack_id: pack.into(),
            chat_id: chat.map(Into::into),
            replace: None,
            text: text.into(),
            context: "{}".into(),
            prompt: "p".into(),
            fresh_prompt: "f".into(),
            system: "s".into(),
        }
    }

    fn done(text: &str) -> Reply {
        Reply { session: Some(SESSION.into()), ..Reply::of(text.into(), Outcome::Done) }
    }

    /// (id, role, text, status) of every message.
    fn messages(conn: &Mutex<Connection>) -> Vec<(i64, String, String, String)> {
        let conn = conn.lock().unwrap();
        let mut stmt = conn.prepare("SELECT id, role, text, status FROM chat_messages ORDER BY id").unwrap();
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
        rows.collect::<rusqlite::Result<_>>().unwrap()
    }

    fn texts(conn: &Mutex<Connection>) -> Vec<String> {
        messages(conn).into_iter().map(|m| m.2).collect()
    }

    fn chat_field(conn: &Mutex<Connection>, column: &str) -> Option<String> {
        conn.lock().unwrap().query_row(&format!("SELECT {column} FROM chats"), [], |r| r.get(0)).unwrap()
    }

    #[test]
    fn a_session_is_only_kept_after_a_finished_answer() {
        with_pack(|conn, _, pack| {
            let (chat, session) = add_question(conn, &question(pack, None, " Was ist\nRegress? ")).unwrap();
            assert_eq!(session, None);
            assert_eq!(chat_field(conn, "title").as_deref(), Some("Was ist Regress?"));
            add_reply(conn, &chat, &done("Rückgriff.")).unwrap();

            let next = question(pack, Some(&chat), "Und dann?");
            assert_eq!(add_question(conn, &next).unwrap(), (chat.clone(), Some(SESSION.into())));
            // Taken out meanwhile: Prep could end now.
            assert_eq!(chat_field(conn, "session_id"), None);
            add_reply(conn, &chat, &Reply::of("Halb".into(), Outcome::Cancelled)).unwrap();
            assert_eq!(add_question(conn, &next).unwrap().1, None);
            let all: Vec<_> = messages(conn).into_iter().map(|m| (m.1, m.2, m.3)).collect();
            assert_eq!(all[0], ("user".into(), "Was ist\nRegress?".into(), DONE.into()));
            assert_eq!(all[3], ("assistant".into(), "Halb".into(), STOPPED.into()));
        });
    }

    #[test]
    fn asking_again_replaces_what_came_after() {
        with_pack(|conn, _, pack| {
            let (chat, _) = add_question(conn, &question(pack, None, "eins")).unwrap();
            add_reply(conn, &chat, &done("A")).unwrap();
            add_question(conn, &question(pack, Some(&chat), "zwei")).unwrap();
            add_reply(conn, &chat, &done("B")).unwrap();
            let ids: Vec<i64> = messages(conn).iter().map(|m| m.0).collect();
            let again = |id, text| Question { replace: Some(id), ..question(pack, Some(&chat), text) };

            // Only a question can be asked again, and only in its own chat.
            assert!(add_question(conn, &again(ids[1], "x")).is_err());
            assert!(add_question(conn, &again(999, "x")).is_err());
            let elsewhere = Question { replace: Some(ids[0]), ..question(pack, None, "x") };
            assert!(add_question(conn, &elsewhere).is_err());
            assert_eq!(texts(conn), ["eins", "A", "zwei", "B"]);

            // A new session: the old one knows what was replaced.
            assert_eq!(add_question(conn, &again(ids[2], "drei")).unwrap().1, None);
            assert_eq!(texts(conn), ["eins", "A", "drei"]);
            assert_eq!(chat_field(conn, "title").as_deref(), Some("eins"));
            add_question(conn, &again(ids[0], "vier")).unwrap();
            assert_eq!(texts(conn), ["vier"]);
            assert_eq!(chat_field(conn, "title").as_deref(), Some("vier"));

            rename(conn, &chat, " Mein  Chat ").unwrap();
            let first = messages(conn)[0].0;
            add_question(conn, &again(first, "fünf")).unwrap();
            assert_eq!(chat_field(conn, "title").as_deref(), Some("Mein Chat"));
        });
    }

    #[test]
    fn what_cannot_be_asked_changes_nothing() {
        with_pack(|conn, _, pack| {
            assert!(add_question(conn, &question(pack, None, "  ")).is_err());
            assert!(add_question(conn, &question(pack, None, &"x".repeat(MAX_QUESTION + 1))).is_err());
            assert!(add_question(conn, &Question { system: "".into(), ..question(pack, None, "x") }).is_err());
            assert!(add_question(conn, &question("no-pack", None, "x")).is_err());
            assert!(messages(conn).is_empty());
            let (chat, _) = add_question(conn, &question(pack, None, "x")).unwrap();
            // A chat of another pack.
            assert_eq!(add_question(conn, &question("other", Some(&chat), "x")).unwrap_err(), GONE);
            assert_eq!(messages(conn).len(), 1);
        });
    }

    #[test]
    fn only_a_real_session_id_becomes_an_argument() {
        with_pack(|conn, _, pack| {
            let (chat, _) = add_question(conn, &question(pack, None, "x")).unwrap();
            add_reply(conn, &chat, &Reply { session: Some("--bare".into()), ..done("y") }).unwrap();
            assert_eq!(add_question(conn, &question(pack, Some(&chat), "z")).unwrap().1, None);
        });
    }

    #[test]
    fn deleted_chats_and_packs_take_their_messages_and_late_answers_with_them() {
        with_pack(|conn, _, pack| {
            let (chat, _) = add_question(conn, &question(pack, None, "x")).unwrap();
            assert!(rename(conn, &chat, "  ").is_err());
            delete(conn, &chat).unwrap();
            assert!(rename(conn, &chat, "x").is_err());
            add_reply(conn, &chat, &done("late")).unwrap();
            assert!(messages(conn).is_empty());

            add_question(conn, &question(pack, None, "x")).unwrap();
            conn.lock().unwrap().execute("DELETE FROM packs WHERE id = ?1", [pack]).unwrap();
            assert!(messages(conn).is_empty());
        });
    }

    #[test]
    fn a_reply_says_how_it_ended() {
        let limit = Reply::of("so far".into(), Outcome::Limit(99));
        assert_eq!((limit.status, limit.wait_until, limit.text.as_str()), (FAILED, Some(99), "so far"));
        assert_eq!(Reply::of(String::new(), Outcome::Done).status, FAILED);
        assert_eq!(Reply::of("x".into(), Outcome::Failed("why".into())).error.as_deref(), Some("why"));
    }

    fn delta(text: &str) -> Json {
        json!({ "type": "stream_event", "parent_tool_use_id": null,
                "event": { "type": "content_block_delta", "index": 1, "delta": { "type": "text_delta", "text": text } } })
    }

    fn block(content: Json) -> Json {
        json!({ "type": "assistant", "message": { "model": "claude-opus-5-5", "content": [content] } })
    }

    #[test]
    fn an_answer_grows_and_no_part_comes_twice() {
        let start = json!({ "type": "stream_event", "event": { "type": "message_start" } });
        let mut a = Answer::default();
        assert!(!a.take(&start));
        a.take(&delta("Der **Reg"));
        a.take(&delta("ress**"));
        assert_eq!(a.text(), "Der **Regress**");
        assert!(a.take(&block(json!({ "type": "text", "text": "Der **Regress**" }))));
        assert_eq!(a.text(), "Der **Regress**");
        // Thinking and tools are not part of it.
        let thinking = json!({ "type": "stream_event", "event": { "type": "content_block_delta",
            "delta": { "type": "thinking_delta", "thinking": "hm" } } });
        a.take(&thinking);
        assert!(!a.take(&block(json!({ "type": "thinking", "thinking": "hm" }))));
        assert!(!a.take(&block(json!({ "type": "tool_use", "name": "Read", "input": {} }))));
        a.take(&start);
        a.take(&delta("Zwei"));
        assert_eq!(a.text(), "Der **Regress**\n\nZwei");
        // The connection broke, and Claude Code asks again.
        a.take(&start);
        a.take(&delta("Zweitens"));
        assert_eq!(a.text(), "Der **Regress**\n\nZweitens");
    }

    #[test]
    fn claude_codes_own_messages_are_no_answer() {
        let mut a = Answer::default();
        let text = json!([{ "type": "text", "text": "You've hit your 5-hour limit" }]);
        a.take(&json!({ "type": "assistant", "error": "rate_limit", "message": { "content": text } }));
        a.take(&json!({ "type": "assistant", "message": { "model": "<synthetic>", "content": text } }));
        assert_eq!(a.text(), "");
    }

    #[test]
    fn answers_are_found_stopped_and_waited_for() {
        let chats = Arc::new(Chats::default());
        let add = |chat: &str, pack: &str| {
            let stop = Arc::new(AtomicBool::new(false));
            let live = Live {
                chat_id: chat.into(), pack_id: pack.into(), text: String::new(), step: String::new(), started_at: 0,
            };
            chats.slots.lock().unwrap().insert(chat.into(), Slot { live, stop: stop.clone() });
            stop
        };
        let (a, b) = (add("a", "p"), add("b", "q"));
        assert!(chats.check_free(Some("a")).is_err());
        chats.check_free(Some("c")).unwrap();
        chats.check_free(None).unwrap();
        // Ends as the thread that answers does, once it is told to.
        let ending = {
            let (chats, a) = (chats.clone(), a.clone());
            thread::spawn(move || {
                while !a.load(Ordering::SeqCst) {
                    thread::sleep(Duration::from_millis(5));
                }
                chats.slots.lock().unwrap().remove("a");
            })
        };
        chats.end(Which::Pack("p")).unwrap();
        ending.join().unwrap();
        assert!(!b.load(Ordering::SeqCst));
        assert_eq!(chats.live().len(), 1);
        chats.end(Which::Chat("a")).unwrap();
        chats.stop("b");
        assert!(b.load(Ordering::SeqCst));
        add("c", "p");
        add("d", "p");
        assert!(chats.check_free(None).unwrap_err().contains("other chats"));
    }
}
