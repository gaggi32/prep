//! What a run's stream says (docs/RUNNER.md §3 and §5): the progress the
//! windows and the tray show, and how the run ended.
//!
//! The stream itself stays here. It repeats every file Claude reads, so one
//! line can be several MB; the windows get [`Progress`], which is small.
//!
//! An event this doesn't know never breaks a run.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value as Json;

use crate::claude::{Ended, Stop, CHAT_TOOLS};

const SKILL: &str = "prep:exam-prep-pack";
const PLUGIN: &str = "prep";
const MAX_LOG: usize = 300;
const MAX_TEXT: usize = 300;
const MAX_TASKS: usize = 50;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Task {
    pub id: String,
    pub subject: String,
    /// "pending", "in_progress" or "completed".
    pub status: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LogLine {
    /// Seconds since the run started.
    pub at: u64,
    pub text: String,
    pub problem: bool,
}

/// What the windows show of a run.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct Progress {
    pub tasks: Vec<Task>,
    pub step: String,
    /// The latest thing Claude wrote.
    pub said: String,
    pub log: Vec<LogLine>,
    /// Goes up with every file written, so a list of files knows to look again.
    pub writes: u32,
}

impl Progress {
    /// (the task it is at, how many there are), once there are any.
    pub fn position(&self) -> Option<(usize, usize)> {
        let done = self.tasks.iter().filter(|t| t.status == "completed").count();
        let all = self.tasks.len();
        (all > 0).then(|| ((done + 1).min(all), all))
    }

    pub fn note(&mut self, at: u64, text: impl Into<String>, problem: bool) {
        let text = text.into();
        // The same step again (a file read in parts) is one line.
        if self.log.last().is_some_and(|l| l.text == text) {
            return;
        }
        self.log.push(LogLine { at, text, problem });
        if self.log.len() > MAX_LOG {
            self.log.remove(0);
        }
    }
}

/// The numbers of a `result` event.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Numbers {
    pub duration_ms: Option<i64>,
    pub turns: Option<i64>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub cost_usd: Option<f64>,
}

impl Numbers {
    /// Both together, for a run that took more than one start.
    pub fn plus(self, more: Numbers) -> Numbers {
        fn add<T: std::ops::Add<Output = T>>(a: Option<T>, b: Option<T>) -> Option<T> {
            match (a, b) {
                (Some(a), Some(b)) => Some(a + b),
                (a, b) => a.or(b),
            }
        }
        Numbers {
            duration_ms: add(self.duration_ms, more.duration_ms),
            turns: add(self.turns, more.turns),
            input_tokens: add(self.input_tokens, more.input_tokens),
            output_tokens: add(self.output_tokens, more.output_tokens),
            cost_usd: add(self.cost_usd, more.cost_usd),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
struct Finish {
    ok: bool,
    text: String,
    numbers: Numbers,
}

/// What `apiKeySource` says for the key in the environment.
const ENV_KEY: &str = "ANTHROPIC_API_KEY";

/// Reads one run's stream.
pub struct Watch {
    pack: PathBuf,
    use_api_key: bool,
    /// A chat has no skill and may only read.
    chat: bool,
    /// The tools a chat may have.
    tools: &'static [&'static str],
    pub progress: Progress,
    /// Known once the run has begun.
    pub session_id: Option<String>,
    pub model: Option<String>,
    /// It used a tool: there is work a resumed run can go on with.
    pub worked: bool,
    finish: Option<Finish>,
    /// The code of an API error, like "authentication_failed".
    api_error: Option<String>,
    rate_limit: Json,
    /// The step to show again once Claude can be reached.
    before_retry: Option<String>,
    /// Tasks and writes whose result hasn't come yet, by tool use id.
    pending: HashMap<String, Pending>,
    /// Finished tasks of the session from before this run, which only show
    /// when Claude takes one up again.
    earlier: Vec<Task>,
}

enum Pending {
    Task(String),
    Write,
}

/// On one line, and short.
fn brief(text: &str) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match flat.char_indices().nth(MAX_TEXT) {
        Some((cut, _)) => format!("{}…", &flat[..cut]),
        None => flat,
    }
}

fn str_of<'a>(json: &'a Json, key: &str) -> &'a str {
    json.get(key).and_then(Json::as_str).unwrap_or_default()
}

/// A tool result's text: a string, or a list of blocks.
fn result_text(block: &Json) -> String {
    match block.get("content") {
        Some(Json::String(s)) => s.clone(),
        Some(Json::Array(blocks)) => blocks.iter().map(|b| str_of(b, "text")).collect::<Vec<_>>().join(" "),
        _ => String::new(),
    }
}

fn blocks(event: &Json) -> &[Json] {
    event.pointer("/message/content").and_then(Json::as_array).map_or(&[], Vec::as_slice)
}

/// Whether a list of names, or of objects with a name, has `name`.
fn has_name(event: &Json, key: &str, name: &str) -> bool {
    let list = event.get(key).and_then(Json::as_array).map_or(&[][..], Vec::as_slice);
    list.iter().any(|item| item.as_str().unwrap_or_else(|| str_of(item, "name")) == name)
}

impl Watch {
    pub fn new(pack: &Path, use_api_key: bool) -> Self {
        Self {
            pack: pack.to_owned(),
            use_api_key,
            chat: false,
            tools: CHAT_TOOLS,
            progress: Progress::default(),
            session_id: None,
            model: None,
            worked: false,
            finish: None,
            api_error: None,
            rate_limit: Json::Null,
            before_retry: None,
            pending: HashMap::new(),
            earlier: Vec::new(),
        }
    }

    /// The same for a question in a chat.
    pub fn for_chat(pack: &Path, use_api_key: bool) -> Self {
        Self { chat: true, ..Self::new(pack, use_api_key) }
    }

    /// The same for a question from the browser: no tools at all.
    pub fn for_ask(folder: &Path, use_api_key: bool) -> Self {
        Self { tools: &[], ..Self::for_chat(folder, use_api_key) }
    }

    /// Start with the session's tasks: a resumed one only names their ids. A
    /// new session has none. A list that is all done would show a new run (a
    /// repair) as finished from the start, so that one stays out of sight.
    pub fn set_tasks(&mut self, tasks: Vec<Task>) {
        let all_done = tasks.iter().all(|t| t.status == "completed");
        (self.earlier, self.progress.tasks) = if all_done { (tasks, Vec::new()) } else { (Vec::new(), tasks) };
    }

    /// Every task of the session, for the next run in it.
    pub fn tasks(&self) -> Vec<Task> {
        self.earlier.iter().chain(&self.progress.tasks).cloned().collect()
    }

    pub fn has_result(&self) -> bool {
        self.finish.is_some()
    }

    pub fn numbers(&self) -> Numbers {
        self.finish.as_ref().map(|f| f.numbers.clone()).unwrap_or_default()
    }

    /// Take in one event that came `at` seconds into the run. Err: this is not
    /// the run Prep started, so end it.
    pub fn take(&mut self, event: &Json, at: u64) -> Result<(), String> {
        let kind = (str_of(event, "type"), str_of(event, "subtype"));
        // Claude is thinking or answering, so it was reached.
        if matches!(kind, ("assistant", _) | ("system", "thinking_tokens")) {
            if let Some(step) = self.before_retry.take() {
                self.progress.step = step;
            }
        }
        match kind {
            ("system", "init") => return self.begin(event),
            ("system", "permission_denied") => {
                let what = format!("Not allowed: {} ({})", str_of(event, "tool_name"), str_of(event, "decision_reason"));
                self.progress.note(at, brief(&what), true);
            }
            ("system", "api_retry") => {
                let n = |key| event.get(key).and_then(Json::as_u64).unwrap_or_default();
                let step = format!("Claude can't be reached, trying again ({} of {})", n("attempt"), n("max_retries"));
                self.progress.note(at, step.as_str(), true);
                let before = std::mem::replace(&mut self.progress.step, step);
                self.before_retry.get_or_insert(before);
            }
            ("assistant", _) => {
                if let Some(code) = event.get("error").and_then(Json::as_str) {
                    self.api_error = Some(code.to_owned());
                }
                for block in blocks(event) {
                    match str_of(block, "type") {
                        "tool_use" => self.tool_use(block, at),
                        "text" if !str_of(block, "text").trim().is_empty() => {
                            self.progress.said = brief(str_of(block, "text"));
                        }
                        _ => {}
                    }
                }
            }
            ("user", _) => {
                for block in blocks(event).iter().filter(|b| str_of(b, "type") == "tool_result") {
                    self.tool_result(block, at);
                }
            }
            ("rate_limit_event", _) => {
                self.rate_limit = event.get("rate_limit_info").cloned().unwrap_or_default();
            }
            ("result", subtype) => {
                let is_error = event.get("is_error").and_then(Json::as_bool).unwrap_or(false);
                // Some errors come as a list instead of a text.
                let errors = event.get("errors").and_then(Json::as_array).map_or(&[][..], Vec::as_slice);
                let mut texts: Vec<&str> = errors.iter().filter_map(Json::as_str).collect();
                texts.extend(event.get("result").and_then(Json::as_str));
                let int = |path: &str| event.pointer(path).and_then(Json::as_i64);
                // Most of a run's input is read from or written to the cache.
                let input = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]
                    .iter()
                    .filter_map(|key| int(&format!("/usage/{key}")))
                    .reduce(|a, b| a.saturating_add(b));
                self.finish = Some(Finish {
                    ok: subtype == "success" && !is_error,
                    text: texts.join(" "),
                    numbers: Numbers {
                        duration_ms: int("/duration_ms"),
                        turns: int("/num_turns"),
                        input_tokens: input,
                        output_tokens: int("/usage/output_tokens"),
                        cost_usd: event.get("total_cost_usd").and_then(Json::as_f64),
                    },
                });
            }
            _ => {}
        }
        Ok(())
    }

    /// The `init` event: what Claude Code really started with.
    fn begin(&mut self, event: &Json) -> Result<(), String> {
        let key = str_of(event, "apiKeySource");
        // Only the key the user chose not to use. Any other one belongs to how
        // they signed in to Claude Code, such as with a Console account.
        if !self.use_api_key && key == ENV_KEY {
            return Err(format!(
                "Claude Code wanted to use {ENV_KEY}, which you chose not to use, so Prep stopped it. \
                 You can change that in Settings."
            ));
        }
        if self.chat {
            let tools = event.get("tools").and_then(Json::as_array);
            let only_reads = |t: &Json| t.as_str().is_some_and(|name| self.tools.contains(&name));
            if !tools.is_some_and(|tools| tools.iter().all(only_reads)) {
                return Err("Claude Code started with more than reading allowed, so Prep stopped it.".into());
            }
        } else if !has_name(event, "plugins", PLUGIN) || !has_name(event, "skills", SKILL) {
            return Err("Prep's skill did not load. Install Prep again.".into());
        }
        if event.get("mcp_servers").and_then(Json::as_array).is_some_and(|s| !s.is_empty()) {
            return Err("Claude Code loaded other tools (MCP servers), so Prep stopped it.".into());
        }
        // cmd.exe can't start in a network folder: it goes to the Windows one.
        let real = |p: &Path| p.canonicalize().ok();
        let cwd = real(Path::new(str_of(event, "cwd")));
        if cwd.is_none() || cwd != real(&self.pack) {
            return Err("Claude Code did not start in the pack's folder, so Prep stopped it.".into());
        }
        self.session_id = Some(str_of(event, "session_id").to_owned()).filter(|s| !s.is_empty());
        self.model = Some(brief(str_of(event, "model"))).filter(|m| !m.is_empty());
        Ok(())
    }

    /// A path as Claude names it, as its place in the pack ("out/guide.md").
    fn place(&self, path: &str) -> String {
        let path = path.replace('\\', "/");
        let pack = self.pack.to_string_lossy().replace('\\', "/");
        let pack = pack.trim_end_matches('/');
        let inside = match path.get(..pack.len()) {
            // Windows and macOS don't mind a different case.
            Some(start) if start.eq_ignore_ascii_case(pack) => path[pack.len()..].strip_prefix('/'),
            _ => None,
        };
        inside.unwrap_or(&path).trim_start_matches("./").to_owned()
    }

    fn tool_use(&mut self, block: &Json, at: u64) {
        self.worked = true;
        let none = Json::Null;
        let input = block.get("input").unwrap_or(&none);
        let id = str_of(block, "id").to_owned();
        let name = str_of(block, "name");
        match name {
            "TaskCreate" => {
                self.pending.insert(id, Pending::Task(brief(str_of(input, "subject"))));
                return;
            }
            "TaskUpdate" => {
                let (task, status) = (str_of(input, "taskId"), str_of(input, "status"));
                if let Some(at) = self.earlier.iter().position(|t| t.id == task) {
                    let reopened = self.earlier.remove(at);
                    self.progress.tasks.push(reopened);
                }
                if status == "deleted" {
                    self.progress.tasks.retain(|t| t.id != task);
                } else if let Some(t) = self.progress.tasks.iter_mut().find(|t| t.id == task) {
                    if matches!(status, "pending" | "in_progress" | "completed") {
                        t.status = status.to_owned();
                    }
                }
                return;
            }
            "Write" | "Edit" => {
                self.pending.insert(id, Pending::Write);
            }
            _ => {}
        }
        let file = self.place(str_of(input, "file_path"));
        if let Some(step) = step(name, &file, str_of(input, "pages")) {
            self.progress.note(at, step.as_str(), false);
            self.progress.step = step;
        }
    }

    fn tool_result(&mut self, block: &Json, at: u64) {
        let pending = self.pending.remove(str_of(block, "tool_use_id"));
        if block.get("is_error").and_then(Json::as_bool).unwrap_or(false) {
            self.progress.note(at, brief(&result_text(block)), true);
            return;
        }
        match pending {
            Some(Pending::Write) => self.progress.writes += 1,
            Some(Pending::Task(subject)) => {
                // "Task #1 created successfully: Read the sources"
                let text = result_text(block);
                let id: String = text
                    .split_once('#')
                    .map(|(_, rest)| rest.chars().take_while(char::is_ascii_alphanumeric).collect())
                    .unwrap_or_default();
                let known = self.progress.tasks.iter().any(|t| t.id == id);
                if !id.is_empty() && !known && self.progress.tasks.len() < MAX_TASKS {
                    // Claude gave an old number out again: the new task counts.
                    self.earlier.retain(|t| t.id != id);
                    self.progress.tasks.push(Task { id, subject, status: "pending".into() });
                }
            }
            None => {}
        }
    }
}

/// What a tool call is doing, for the user.
fn step(tool: &str, file: &str, pages: &str) -> Option<String> {
    Some(match (tool, file) {
        ("Skill", _) => "Loading the Prep skill".into(),
        ("Read", "request.json" | "work/formats.md") => "Reading the job".into(),
        ("Read", _) => {
            let name = file.rsplit('/').next().unwrap_or_default();
            match pages {
                "" => brief(&format!("Reading {name}")),
                _ => brief(&format!("Reading {name} (pages {pages})")),
            }
        }
        ("Write" | "Edit", "out/guide.md") => "Writing the study guide".into(),
        ("Write" | "Edit", "out/exercises.json") => "Writing the exercises".into(),
        ("Write" | "Edit", "out/coverage.json") => "Writing the coverage".into(),
        ("Write" | "Edit", "out/glossary.json") => "Writing the glossary".into(),
        ("Write" | "Edit", "out/result.json") => "Writing the summary".into(),
        ("Write" | "Edit", _) if file.starts_with("work/") => "Taking notes".into(),
        ("Glob" | "Grep", _) => "Looking through the materials".into(),
        _ => return None,
    })
}

// ---- how it ended ----------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// Claude stopped by itself. Whether there is a pack is for the check.
    Done,
    Cancelled,
    /// The usage limit; it is over at this Unix time.
    Limit(i64),
    /// The session to resume is not on this computer (any more).
    NoSession,
    /// The model can't be used, and why.
    NoModel(String),
    Failed(String),
}

/// A reset that should have been long ago: don't try again at once.
const MIN_WAIT: i64 = 5 * 60;

impl Watch {
    /// How the run ended, `now` being the Unix time.
    pub fn outcome(&self, ended: &Ended, now: i64) -> Outcome {
        match &ended.stop {
            Some(Stop::Cancelled) => return Outcome::Cancelled,
            Some(Stop::Refused(why)) => return Outcome::Failed(why.clone()),
            Some(Stop::Stalled | Stop::TimedOut) => {
                return Outcome::Failed(
                    "Took too long, so Prep stopped it. What Claude wrote so far is kept.".into(),
                )
            }
            None => {}
        }
        let said = match &self.finish {
            Some(f) if f.ok => return Outcome::Done,
            Some(f) if !f.text.trim().is_empty() => f.text.as_str(),
            _ => ended.stderr.as_str(),
        };
        let lower = said.to_lowercase().replace('’', "'");
        let has = |words: &[&str]| words.iter().any(|w| lower.contains(w));
        let code = self.api_error.as_deref().unwrap_or_default();

        if has(&["no conversation found with session id"]) {
            return Outcome::NoSession;
        }
        if str_of(&self.rate_limit, "status") == "rejected" || (has(&["you've hit your"]) && has(&["limit"])) {
            return match self.limit_resets(&lower) {
                Some(at) => Outcome::Limit(at.max(now + if at > now { 0 } else { MIN_WAIT })),
                None => Outcome::Failed(format!("Your Claude limit is used up. Claude Code says: {}", brief(said))),
            };
        }
        if code == "model_not_found" || has(&["issue with the selected model"]) {
            return Outcome::NoModel(brief(said));
        }
        if has(&["invalid api key"]) {
            return Outcome::Failed(
                "The API key in ANTHROPIC_API_KEY was refused. Fix it, or choose not to use it in Settings.".into(),
            );
        }
        if code == "authentication_failed" || has(&["/login", "not logged in"]) {
            return Outcome::Failed(
                "Claude Code is not signed in. Open a terminal, run \"claude\" and type \"/login\".".into(),
            );
        }
        let network = [
            "connection", "econn", "enotfound", "eai_again", "etimedout", "unable to connect", "network",
            "fetch failed", "timed out",
        ];
        if has(&["api error"]) && has(&network) {
            return Outcome::Failed(format!(
                "Claude can't be reached. Check your internet connection, then try again. \
                 What Claude wrote so far is kept. ({})",
                brief(said)
            ));
        }
        if has(&["unknown option"]) {
            return Outcome::Failed("This Claude Code is too old. Run \"claude update\" in a terminal.".into());
        }
        Outcome::Failed(match (brief(said), ended.code) {
            (said, _) if !said.is_empty() => said,
            (_, Some(code)) => format!("Claude Code stopped without a result (exit code {code})."),
            _ => "Claude Code stopped without a result.".into(),
        })
    }

    /// When the limit is over, if the last `rate_limit_event` says so. `said`
    /// is what the error says, in lower case.
    fn limit_resets(&self, said: &str) -> Option<i64> {
        // A spending limit has no time at which it is over.
        if said.contains("spend") {
            return None;
        }
        let at = |json: &Json| json.get("resetsAt").and_then(Json::as_i64);
        if str_of(&self.rate_limit, "status") == "rejected" {
            return at(&self.rate_limit);
        }
        let window = if said.contains("week") { "seven_day" } else { "five_hour" };
        self.rate_limit.pointer(&format!("/unifiedWindows/{window}")).and_then(at)
    }
}

// ---- the log on disk -------------------------------------------------------------

/// A line this short is kept as it is.
const MAX_LINE: usize = 16 * 1024;
const MAX_STRING: usize = 2000;

/// A stream line for the log, without the files Claude read and wrote: those
/// would make it many MB, and copies of the course materials.
pub fn log_line(raw: &[u8], event: Option<&Json>) -> Vec<u8> {
    fn shorten(json: &mut Json) {
        match json {
            Json::String(s) if s.len() > MAX_STRING => {
                let cut = (0..=200).rev().find(|i| s.is_char_boundary(*i)).unwrap_or(0);
                *s = format!("{}… ({} bytes)", &s[..cut], s.len());
            }
            Json::Array(list) => list.iter_mut().for_each(shorten),
            Json::Object(map) => map.values_mut().for_each(shorten),
            _ => {}
        }
    }
    let mut line = match event {
        Some(event) if raw.len() > MAX_LINE => {
            let mut event = event.clone();
            shorten(&mut event);
            event.to_string().into_bytes()
        }
        _ => raw[..raw.len().min(MAX_LINE)].to_vec(),
    };
    if line.last() != Some(&b'\n') {
        line.push(b'\n');
    }
    line
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_795_900_000;

    fn here() -> PathBuf {
        std::env::temp_dir()
    }

    fn init() -> Json {
        json!({
            "type": "system", "subtype": "init", "cwd": here(), "session_id": "s-1", "model": "claude-opus-5-5",
            "tools": ["Read"], "mcp_servers": [], "apiKeySource": "none",
            "skills": ["design", "prep:exam-prep-pack"],
            "plugins": [{ "name": "other" }, { "name": "prep", "source": "prep@inline" }],
        })
    }

    fn watch(events: &[Json]) -> Watch {
        let mut w = Watch::new(&here(), false);
        for e in events {
            w.take(e, 7).unwrap();
        }
        w
    }

    fn tool(id: &str, name: &str, input: Json) -> Json {
        json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use", "id": id, "name": name, "input": input }] } })
    }

    fn answer(id: &str, content: Json) -> Json {
        json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": id, "content": content }] } })
    }

    fn failed(result: &str) -> Json {
        json!({ "type": "result", "subtype": "success", "is_error": true, "result": result })
    }

    fn api_error(code: &str) -> Json {
        json!({ "type": "assistant", "error": code, "message": { "content": [] } })
    }

    fn outcome(events: &[Json]) -> Outcome {
        watch(events).outcome(&Ended { code: Some(1), ..Ended::default() }, NOW)
    }

    fn message(events: &[Json]) -> String {
        match outcome(events) {
            Outcome::Failed(message) => message,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn a_run_that_is_not_the_one_started_is_refused() {
        let w = watch(&[init()]);
        assert_eq!((w.session_id.as_deref(), w.model.as_deref()), (Some("s-1"), Some("claude-opus-5-5")));
        let refused = |key: &str, value: Json| {
            let mut event = init();
            event[key] = value;
            Watch::new(&here(), false).take(&event, 0).expect_err(key)
        };
        assert!(refused("apiKeySource", json!("ANTHROPIC_API_KEY")).contains("chose not to use"));
        assert!(refused("skills", json!(["design"])).contains("skill"));
        assert!(refused("plugins", json!([])).contains("skill"));
        assert!(refused("mcp_servers", json!([{ "name": "blender" }])).contains("MCP"));
        assert!(refused("cwd", json!(here().parent().unwrap())).contains("folder"));
        assert!(refused("cwd", json!("")).contains("folder"));

        let mut with_key = init();
        with_key["apiKeySource"] = json!("ANTHROPIC_API_KEY");
        assert!(Watch::new(&here(), true).take(&with_key, 0).is_ok());
        // Signed in with a Console account: not the key in the environment.
        with_key["apiKeySource"] = json!("/login managed key");
        assert!(Watch::new(&here(), false).take(&with_key, 0).is_ok());
    }

    #[test]
    fn a_chat_needs_no_skill_but_may_only_read() {
        let take = |tools: Json| {
            let mut event = init();
            event["skills"] = json!([]);
            event["plugins"] = json!([]);
            event["tools"] = tools;
            Watch::for_chat(&here(), false).take(&event, 0)
        };
        assert!(take(json!(["Glob", "Grep", "Read"])).is_ok());
        let ask = |tools: Json| {
            let mut event = init();
            event["tools"] = tools;
            Watch::for_ask(&here(), false).take(&event, 0)
        };
        assert_eq!(ask(json!([])), Ok(()));
        for tools in [json!(["Read"]), json!(["WebFetch"]), Json::Null] {
            assert!(ask(tools).is_err());
        }
        for tools in [json!(["Read", "Write"]), json!(["Bash"]), json!([{ "name": "Read" }]), Json::Null] {
            assert!(take(tools).unwrap_err().contains("reading"));
        }
        // The rest is checked as for a run.
        let mut with_key = init();
        with_key["apiKeySource"] = json!("ANTHROPIC_API_KEY");
        assert!(Watch::for_chat(&here(), false).take(&with_key, 0).unwrap_err().contains("chose not to use"));
    }

    #[test]
    fn the_checklist_follows_claudes_tasks() {
        let mut w = watch(&[
            tool("a", "TaskCreate", json!({ "subject": "Unterlagen lesen" })),
            tool("b", "TaskCreate", json!({ "subject": "Übungen\nschreiben" })),
        ]);
        assert_eq!(w.progress.position(), None);
        // The answers name the ids, in any order, as a text or as blocks.
        w.take(&answer("b", json!([{ "type": "text", "text": "Task #2 created successfully: x" }])), 8).unwrap();
        w.take(&answer("a", json!("Task #1 created successfully: Unterlagen lesen")), 8).unwrap();
        w.take(&tool("c", "TaskUpdate", json!({ "taskId": "1", "status": "in_progress" })), 9).unwrap();
        assert_eq!(w.progress.position(), Some((1, 2)));
        w.take(&tool("d", "TaskUpdate", json!({ "taskId": "1", "status": "completed" })), 9).unwrap();
        w.take(&tool("e", "TaskUpdate", json!({ "taskId": "9", "status": "completed" })), 9).unwrap();
        w.take(&tool("f", "TaskUpdate", json!({ "taskId": "2", "status": "odd" })), 9).unwrap();
        let tasks: Vec<_> = w.progress.tasks.iter().map(|t| (t.id.as_str(), t.subject.as_str(), t.status.as_str())).collect();
        assert_eq!(tasks, [("2", "Übungen schreiben", "pending"), ("1", "Unterlagen lesen", "completed")]);
        assert_eq!(w.progress.position(), Some((2, 2)));
        w.take(&tool("g", "TaskUpdate", json!({ "taskId": "2", "status": "completed" })), 9).unwrap();
        assert_eq!(w.progress.position(), Some((2, 2)));
        w.take(&tool("h", "TaskUpdate", json!({ "taskId": "2", "status": "deleted" })), 9).unwrap();
        assert_eq!(w.progress.position(), Some((1, 1)));
    }

    fn update(id: &str, status: &str) -> Json {
        tool("u", "TaskUpdate", json!({ "taskId": id, "status": status }))
    }

    fn task(id: &str, status: &str) -> Task {
        Task { id: id.into(), subject: format!("Task {id}"), status: status.into() }
    }

    #[test]
    fn a_resumed_session_goes_on_with_its_checklist() {
        // As Claude Code 2.1.332 did it: the first run only made the tasks,
        // the resumed one only updated them.
        let mut first = watch(&[]);
        for id in ["1", "2", "3"] {
            first.take(&tool(id, "TaskCreate", json!({ "subject": format!("Task {id}") })), 1).unwrap();
            first.take(&answer(id, json!(format!("Task #{id} created successfully: x"))), 1).unwrap();
        }
        let mut w = watch(&[]);
        w.set_tasks(first.tasks());
        assert_eq!(w.progress.position(), Some((1, 3)));
        w.take(&update("1", "completed"), 2).unwrap();
        w.take(&update("2", "in_progress"), 2).unwrap();
        assert_eq!(w.progress.tasks, [task("1", "completed"), task("2", "in_progress"), task("3", "pending")]);
        assert_eq!(w.progress.position(), Some((2, 3)));
        assert_eq!(w.tasks(), w.progress.tasks);
        // A new session has nothing of it.
        w.set_tasks(Vec::new());
        assert_eq!((w.progress.position(), w.tasks()), (None, vec![]));
    }

    #[test]
    fn a_finished_checklist_stays_out_of_a_repair_until_it_is_used() {
        let mut w = watch(&[]);
        w.set_tasks(vec![task("1", "completed"), task("2", "completed")]);
        assert_eq!(w.progress.position(), None);
        w.take(&tool("n", "TaskCreate", json!({ "subject": "Task 3" })), 1).unwrap();
        w.take(&answer("n", json!("Task #3 created successfully: Task 3")), 1).unwrap();
        assert_eq!((w.progress.tasks.as_slice(), w.progress.position()), (&[task("3", "pending")][..], Some((1, 1))));
        // Taken up again, it shows. All are kept for the next run.
        w.take(&update("2", "in_progress"), 2).unwrap();
        assert_eq!(w.progress.tasks, [task("3", "pending"), task("2", "in_progress")]);
        assert_eq!(w.tasks(), [task("1", "completed"), task("3", "pending"), task("2", "in_progress")]);
        // A number used again is the new task.
        w.take(&tool("m", "TaskCreate", json!({ "subject": "New" })), 3).unwrap();
        w.take(&answer("m", json!("Task #1 created successfully: New")), 3).unwrap();
        let ids: Vec<_> = w.tasks().into_iter().map(|t| (t.id, t.subject)).collect();
        assert_eq!(ids.iter().filter(|(id, _)| id == "1").collect::<Vec<_>>(), [&("1".to_string(), "New".to_string())]);
    }

    #[test]
    fn steps_are_in_the_users_words() {
        let w = Watch::new(Path::new(r"C:\Users\me\Prep\recht"), false);
        assert_eq!(w.place(r"C:\Users\me\Prep\recht\out\guide.md"), "out/guide.md");
        assert_eq!(w.place("c:/users/ME/prep/recht/work/a.md"), "work/a.md");
        assert_eq!(w.place("sources/a.pdf"), "sources/a.pdf");
        assert_eq!(w.place(r"C:\Users\me\Prep\recht-2\out\guide.md"), "C:/Users/me/Prep/recht-2/out/guide.md");
        // A cut inside a letter is not a panic.
        assert_eq!(w.place(&"ü".repeat(30)), "ü".repeat(30));

        let say = |tool, file, pages| step(tool, file, pages).unwrap_or_default();
        assert_eq!(say("Read", "sources/Lösungen.pdf", "1-20"), "Reading Lösungen.pdf (pages 1-20)");
        assert_eq!(say("Read", "sources/a.png", ""), "Reading a.png");
        assert_eq!(say("Read", "work/formats.md", ""), "Reading the job");
        assert_eq!(say("Edit", "out/exercises.json", ""), "Writing the exercises");
        assert_eq!(say("Write", "work/objectives.md", ""), "Taking notes");
        assert_eq!(say("Grep", "", ""), "Looking through the materials");
        assert_eq!(step("SomethingNew", "", ""), None);
    }

    #[test]
    fn writes_count_once_they_worked_and_errors_are_logged() {
        let mut w = watch(&[tool("a", "Write", json!({ "file_path": "out/guide.md" }))]);
        assert_eq!((w.progress.step.as_str(), w.progress.writes), ("Writing the study guide", 0));
        w.take(&answer("a", json!("ok")), 8).unwrap();
        assert_eq!(w.progress.writes, 1);
        w.take(&tool("b", "Write", json!({ "file_path": "../x" })), 9).unwrap();
        let mut refused = answer("b", json!("--restricted: path outside the working directory"));
        refused["message"]["content"][0]["is_error"] = json!(true);
        w.take(&refused, 10).unwrap();
        assert_eq!(w.progress.writes, 1);
        let last = w.progress.log.last().unwrap();
        assert!(last.problem && last.at == 10 && last.text.contains("--restricted"), "{last:?}");
    }

    #[test]
    fn odd_events_change_nothing() {
        let w = watch(&[
            json!({}),
            json!([]),
            json!("text"),
            json!({ "type": "brand_new", "x": 1 }),
            json!({ "type": "system", "subtype": "thinking_tokens" }),
            json!({ "type": "assistant", "message": { "content": "text" } }),
            json!({ "type": "assistant", "message": { "content": [{ "type": "tool_use" }, 4, null] } }),
            json!({ "type": "user", "message": "x" }),
        ]);
        assert_eq!(w.progress, Progress::default());
        assert!(!w.has_result());
    }

    #[test]
    fn the_log_and_texts_stay_short() {
        let mut p = Progress::default();
        for n in 0..MAX_LOG + 10 {
            p.note(n as u64, format!("line {n}"), false);
            p.note(n as u64, format!("line {n}"), false);
        }
        assert_eq!((p.log.len(), p.log[0].text.as_str()), (MAX_LOG, "line 10"));
        assert_eq!(brief(&"ü ".repeat(1000)).chars().count(), MAX_TEXT + 1);
    }

    #[test]
    fn success_has_its_numbers() {
        let w = watch(&[
            init(),
            json!({ "type": "result", "subtype": "success", "is_error": false, "result": "Done", "duration_ms": 614679,
                    "num_turns": 37, "total_cost_usd": 3.72,
                    "usage": { "input_tokens": 18, "cache_creation_input_tokens": 239740,
                               "cache_read_input_tokens": 990651, "output_tokens": 80248 } }),
        ]);
        assert_eq!(w.outcome(&Ended::default(), NOW), Outcome::Done);
        assert_eq!(
            w.numbers(),
            Numbers {
                duration_ms: Some(614679),
                turns: Some(37),
                input_tokens: Some(1_230_409),
                output_tokens: Some(80248),
                cost_usd: Some(3.72)
            }
        );
    }

    // The next three use what Claude Code 2.1.332 really sent (2026-11-29).

    #[test]
    fn real_failures_become_messages() {
        let signed_out = [init(), api_error("authentication_failed"), failed("Not logged in · Please run /login")];
        assert!(message(&signed_out).contains("not signed in"));
        let bad_key = [api_error("authentication_failed"), failed("Invalid API key · Fix external API key")];
        assert!(message(&bad_key).contains("ANTHROPIC_API_KEY"));
        let offline = "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)";
        assert!(message(&[init(), failed(offline)]).contains("internet connection"));
        assert!(matches!(
            outcome(&[
                api_error("model_not_found"),
                failed("There's an issue with the selected model (claude-nope-9). It may not exist or you may not have access to it.")
            ]),
            Outcome::NoModel(_)
        ));
    }

    #[test]
    fn a_missing_session_is_known_without_an_init() {
        let gone = json!({
            "type": "result", "subtype": "error_during_execution", "is_error": true,
            "errors": ["No conversation found with session ID: 11111111-2222-4333-8444-555555555555"],
        });
        assert_eq!(outcome(&[gone]), Outcome::NoSession);
    }

    #[test]
    fn a_lost_connection_shows_while_it_tries_again() {
        let retry = |n| json!({ "type": "system", "subtype": "api_retry", "attempt": n, "max_retries": 10,
                                "retry_delay_ms": 2231, "error_status": null, "error": "unknown" });
        let mut w = watch(&[retry(3)]);
        assert_eq!(w.progress.step, "Claude can't be reached, trying again (3 of 10)");
        assert!(!w.worked);

        // Reached again: back to what it was doing, also while it only thinks.
        w = watch(&[tool("a", "Write", json!({ "file_path": "out/guide.md" })), retry(1), retry(2)]);
        assert_eq!(w.progress.step, "Claude can't be reached, trying again (2 of 10)");
        w.take(&json!({ "type": "system", "subtype": "thinking_tokens" }), 9).unwrap();
        assert_eq!(w.progress.step, "Writing the study guide");
    }

    fn limits(status: &str) -> Json {
        json!({ "type": "rate_limit_event", "rate_limit_info": {
            "status": status, "resetsAt": NOW + 9200, "rateLimitType": "five_hour",
            "unifiedWindows": { "five_hour": { "utilization": 0.38, "resetsAt": NOW + 9200 },
                                "seven_day": { "utilization": 0.14, "resetsAt": NOW + 90_000 } } } })
    }

    #[test]
    fn the_limit_is_waited_for() {
        let hit = failed("You've hit your 5-hour limit · resets 8pm (Europe/Zurich)");
        // By the event, whatever the text says.
        assert_eq!(outcome(&[limits("rejected"), failed("Something else")]), Outcome::Limit(NOW + 9200));
        // By the text, with the times of an earlier event.
        assert_eq!(outcome(&[limits("allowed"), hit.clone()]), Outcome::Limit(NOW + 9200));
        assert_eq!(
            outcome(&[limits("allowed"), failed("You’ve hit your weekly limit · resets Mon")]),
            Outcome::Limit(NOW + 90_000)
        );
        // No time to wait for.
        assert!(message(&[hit]).contains("limit is used up"));
        assert!(message(&[limits("allowed"), failed("You've hit your monthly spend limit")]).contains("limit"));
        // A time long gone: not again at once.
        let mut old = limits("rejected");
        old["rate_limit_info"]["resetsAt"] = json!(NOW - 50);
        assert_eq!(outcome(&[old, failed("x")]), Outcome::Limit(NOW + MIN_WAIT));
        // Rejected on the way, finished all the same.
        let fine = json!({ "type": "result", "subtype": "success", "is_error": false, "result": "ok" });
        assert_eq!(outcome(&[limits("rejected"), fine]), Outcome::Done);
    }

    #[test]
    fn prep_ending_it_comes_first() {
        let end = |stop| watch(&[failed("x")]).outcome(&Ended { stop: Some(stop), ..Ended::default() }, NOW);
        assert_eq!(end(Stop::Cancelled), Outcome::Cancelled);
        assert_eq!(end(Stop::Refused("why".into())), Outcome::Failed("why".into()));
        assert!(matches!(end(Stop::Stalled), Outcome::Failed(m) if m.contains("Took too long")));
    }

    #[test]
    fn without_a_result_the_error_output_explains() {
        let end = |stderr: &str, code| {
            watch(&[]).outcome(&Ended { stop: None, code, stderr: stderr.into() }, NOW)
        };
        let says = |outcome, text: &str| matches!(outcome, Outcome::Failed(m) if m.contains(text));
        assert!(says(end("error: unknown option '--x'", Some(1)), "claude update"));
        assert!(says(end("boom\n", Some(1)), "boom"));
        assert!(says(end("", Some(7)), "exit code 7"));
        assert!(says(end("", None), "without a result"));
    }

    #[test]
    fn the_log_leaves_out_what_claude_read() {
        let short = b"{\"type\":\"x\"}\n";
        assert_eq!(log_line(short, None), short);
        let event = json!({ "type": "user", "data": "ü".repeat(40_000), "n": [1, { "id": "kept" }] });
        let raw = event.to_string().into_bytes();
        let line = log_line(&raw, Some(&event));
        assert!(line.len() < 1000 && line.ends_with(b"\n"));
        let kept: Json = serde_json::from_slice(&line).unwrap();
        assert_eq!(kept["n"][1]["id"], "kept");
        assert!(kept["data"].as_str().unwrap().ends_with("(80000 bytes)"));
        assert_eq!(log_line(&vec![b'x'; 100_000], None).len(), MAX_LINE + 1);
    }

    /// A whole real run, which is too big and full of textbook pages to keep
    /// in the repo: PREP_STREAM=<stream.jsonl> cargo test -- --ignored replay
    #[test]
    #[ignore = "needs a recorded stream"]
    fn replay_a_recorded_run() {
        let raw = std::fs::read(std::env::var_os("PREP_STREAM").unwrap()).unwrap();
        let mut w: Option<Watch> = None;
        let mut logged = 0;
        for line in raw.split(|b| *b == b'\n').filter(|l| !l.is_empty()) {
            let event: Json = serde_json::from_slice(line).unwrap();
            logged += log_line(line, Some(&event)).len();
            if str_of(&event, "subtype") == "init" {
                w = Some(Watch::new(Path::new(str_of(&event, "cwd")), false));
            }
            if let Some(w) = &mut w {
                w.take(&event, 0).unwrap();
            }
        }
        let w = w.unwrap();
        for line in &w.progress.log {
            println!("{}{}", if line.problem { "! " } else { "" }, line.text);
        }
        let snapshot = serde_json::to_string(&w.progress).unwrap().len();
        println!("{:#?}\n{:?}\nlog {logged} of {} bytes, snapshot {snapshot}", w.progress.tasks, w.numbers(), raw.len());
        assert_eq!(w.outcome(&Ended::default(), NOW), Outcome::Done);
    }
}
