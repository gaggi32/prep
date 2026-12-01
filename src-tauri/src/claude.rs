//! The Claude Code process (docs/RUNNER.md §1, §2, §7): finding `claude`,
//! starting it with fixed flags, and ending it with everything it started.
//!
//! No argument ever holds text from the user or the UI: the prompt goes in on
//! stdin, the system text through a file, and the model name is checked
//! (`settings::valid_model`). An npm install is a `.cmd`, which runs through
//! cmd.exe; Rust's own quoting for those refuses what it can't pass safely.

use std::ffi::{OsStr, OsString};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value as Json;

/// The version every flag was tried on. An older one may not know them all.
pub const MIN_VERSION: (u64, u64, u64) = (2, 1, 332);
/// With one of these set, Claude Code bills an API account, or talks to
/// another server, instead of using the subscription.
const API_ENV: &[&str] = &["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"];
const TOOLS: &str = "Read,Write,Edit,Glob,Grep,Skill,TaskCreate,TaskUpdate";
/// All a chat may use: it reads the pack and can change nothing.
pub const CHAT_TOOLS: &[&str] = &["Read", "Glob", "Grep"];
/// What the skill needs beside SKILL.md, inside the plugin.
pub const FORMATS: &str = "skills/exam-prep-pack/formats.md";

// ---- finding it ----------------------------------------------------------------

/// Where `claude` can be, best first (docs/RUNNER.md §1). Only absolute
/// entries of PATH count: a relative one depends on the current folder.
fn places(home: Option<&Path>, appdata: Option<&Path>, path: Option<&OsStr>) -> Vec<PathBuf> {
    let name = if cfg!(windows) { "claude.exe" } else { "claude" };
    let mut found: Vec<PathBuf> = home.map(|h| h.join(".local").join("bin").join(name)).into_iter().collect();
    if cfg!(not(windows)) {
        // A Mac app does not get the shell's PATH.
        found.extend(["/opt/homebrew/bin/claude", "/usr/local/bin/claude"].map(PathBuf::from));
    }
    let on_path = path.map(|p| std::env::split_paths(p).collect::<Vec<_>>()).unwrap_or_default();
    found.extend(on_path.into_iter().filter(|dir| dir.is_absolute()).map(|dir| dir.join(name)));
    if cfg!(windows) {
        found.extend(appdata.map(|dir| dir.join("npm").join("claude.cmd")));
    }
    found
}

/// The program chosen in Settings, or the first one found. A chosen one that
/// is gone is not replaced by another: that would be a surprise.
pub fn find(chosen: Option<&str>) -> Option<PathBuf> {
    if let Some(chosen) = chosen {
        return Some(PathBuf::from(chosen)).filter(|p| p.is_file());
    }
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from);
    let appdata = std::env::var_os("APPDATA").map(PathBuf::from);
    places(home.as_deref(), appdata.as_deref(), std::env::var_os("PATH").as_deref())
        .into_iter()
        .find(|p| p.is_file())
}

/// "2.1.332 (Claude Code)"; None for any other program's answer.
fn parse_version(out: &str) -> Option<(u64, u64, u64)> {
    let number = out.trim().strip_suffix("(Claude Code)")?.trim();
    let mut parts = number.split('.').map(|p| p.parse::<u64>().ok());
    let version = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(version)
}

/// The API settings in Prep's environment, which Claude Code would use.
pub fn env_sign_in() -> Vec<&'static str> {
    API_ENV.iter().copied().filter(|name| std::env::var_os(name).is_some_and(|v| !v.is_empty())).collect()
}

/// Whether Claude Code gets them. Nothing starts before the user has chosen:
/// using them could cost money, and leaving them out by itself would take
/// away a way to sign in (docs/RUNNER.md §2).
pub fn use_env(choice: Option<bool>, found: &[&str]) -> Result<bool, String> {
    match choice {
        Some(choice) => Ok(choice),
        None if found.is_empty() => Ok(true),
        None => Err(format!(
            "This computer has API settings for Claude ({}). Choose in Settings → claude whether to use them.",
            found.join(", ")
        )),
    }
}

pub const NOT_FOUND: &str = "Claude Code was not found on this computer.";

/// What Settings and the first-run card show.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub path: Option<String>,
    pub version: Option<String>,
    /// Found, is Claude Code, and new enough.
    pub usable: bool,
    /// None when it could not be asked.
    pub signed_in: Option<bool>,
    /// "claude.ai" for a subscription, "api_key" and others.
    pub auth_method: Option<String>,
    /// "pro", "max" …
    pub plan: Option<String>,
    /// The names of the API settings in the environment, never what is in them.
    pub env_names: Vec<&'static str>,
    pub problem: Option<String>,
}

/// Find it and ask it for its version. Err says what is wrong with it.
pub fn check_version(program: &Path) -> Result<String, String> {
    let done = run_short(command(program, &["--version".into()], false), "", Duration::from_secs(20))
        .map_err(|e| format!("Claude Code could not be started: {e}"))?;
    let version = parse_version(&done.stdout).ok_or("That program is not Claude Code.")?;
    let text = format!("{}.{}.{}", version.0, version.1, version.2);
    if version < MIN_VERSION {
        let (a, b, c) = MIN_VERSION;
        return Err(format!(
            "Claude Code {text} is too old: Prep needs {a}.{b}.{c}. Run \"claude update\" in a terminal."
        ));
    }
    Ok(text)
}

/// What `claude auth status` answers; null when it can't be asked.
fn auth_status(program: &Path, use_api_key: bool) -> Json {
    let args = ["auth", "status"].map(OsString::from);
    run_short(command(program, &args, use_api_key), "", Duration::from_secs(20))
        .ok()
        .and_then(|done| serde_json::from_str(&done.stdout).ok())
        .unwrap_or_default()
}

/// How Claude Code signs in: "claude.ai" for a subscription, "api_key",
/// "oauth_token", "third_party" … It tells a token from a subscription, which
/// `apiKeySource` doesn't: that is "none" for both.
pub fn auth_method(program: &Path, use_api_key: bool) -> Option<String> {
    auth_status(program, use_api_key).get("authMethod").and_then(Json::as_str).map(str::to_owned)
}

/// Whether Claude Code is sent to the server in ANTHROPIC_BASE_URL. `auth
/// status` doesn't say: it still answers "claude.ai".
pub fn other_server(use_api_key: bool, base_url: Option<&OsStr>) -> bool {
    use_api_key && base_url.is_some_and(|url| !url.is_empty())
}

/// Everything that can be found out without using tokens.
pub fn status(chosen: Option<&str>, use_env: Option<bool>) -> Status {
    let Some(program) = find(chosen) else {
        let problem = if chosen.is_some() { "The chosen Claude Code program isn't there any more." } else { NOT_FOUND };
        return Status { path: chosen.map(Into::into), problem: Some(problem.into()), ..Status::default() };
    };
    let path = Some(program.display().to_string());
    let version = match check_version(&program) {
        Ok(version) => version,
        Err(problem) => return Status { path, problem: Some(problem), ..Status::default() },
    };
    let auth = auth_status(&program, use_env.unwrap_or(true));
    // It also answers with the account's email and more, which stays here.
    let text = |key: &str| auth.get(key).and_then(Json::as_str).map(str::to_owned);
    Status {
        path,
        version: Some(version),
        usable: true,
        signed_in: auth.get("loggedIn").and_then(Json::as_bool),
        auth_method: text("authMethod"),
        plan: text("subscriptionType"),
        env_names: env_sign_in(),
        problem: None,
    }
}

// ---- the command ---------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Session<'a> {
    New(&'a str),
    Resume(&'a str),
}

pub struct RunArgs<'a> {
    pub model: &'a str,
    pub effort: &'a str,
    pub session: Session<'a>,
    pub pack_id: &'a str,
    pub plugin: &'a Path,
    pub system_file: &'a Path,
}

impl RunArgs<'_> {
    /// docs/RUNNER.md §2, in that order.
    pub fn list(&self) -> Vec<OsString> {
        let mut args: Vec<OsString> = ["-p", "--output-format", "stream-json", "--verbose", "--model", self.model]
            .map(OsString::from)
            .into();
        // Falling back to the same model is an error.
        if self.model != FALLBACK_MODEL {
            args.extend(["--fallback-model", FALLBACK_MODEL].map(OsString::from));
        }
        let (flag, id) = match self.session {
            Session::New(id) => ("--session-id", id),
            Session::Resume(id) => ("--resume", id),
        };
        args.extend(["--effort", self.effort, flag, id, "--name"].map(OsString::from));
        // Never the title: no text of the user's in arguments.
        args.push(format!("Prep {}", self.pack_id).into());
        args.extend(
            [
                "--permission-mode", "acceptEdits",
                "--permission-prompts", "none",
                "--restricted",
                "--tools", TOOLS,
                "--strict-mcp-config",
                "--plugin-dir",
            ]
            .map(OsString::from),
        );
        args.push(self.plugin.into());
        args.push("--append-system-prompt-file".into());
        args.push(self.system_file.into());
        // Or a resumed run gets the first run's system text, old language included.
        args.extend(["--system-prompt-snapshot", "off"].map(OsString::from));
        args
    }
}

/// One question of a chat (docs/RUNNER.md §10): it streams its answer, can only
/// read, and has Prep's system text instead of Claude Code's own.
pub struct ChatArgs<'a> {
    pub model: &'a str,
    pub effort: &'a str,
    pub session: Session<'a>,
    pub chat_id: &'a str,
    pub system_file: &'a Path,
}

impl ChatArgs<'_> {
    pub fn list(&self) -> Vec<OsString> {
        let mut args: Vec<OsString> =
            ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", self.model]
                .map(OsString::from)
                .into();
        if self.model != FALLBACK_MODEL {
            args.extend(["--fallback-model", FALLBACK_MODEL].map(OsString::from));
        }
        let (flag, id) = match self.session {
            Session::New(id) => ("--session-id", id),
            Session::Resume(id) => ("--resume", id),
        };
        args.extend(["--effort", self.effort, flag, id, "--name"].map(OsString::from));
        args.push(format!("Prep chat {}", self.chat_id).into());
        args.extend(
            [
                "--permission-mode", "manual",
                "--permission-prompts", "none",
                "--restricted",
                "--tools", &CHAT_TOOLS.join(","),
                "--strict-mcp-config",
                "--system-prompt-file",
            ]
            .map(OsString::from),
        );
        args.push(self.system_file.into());
        args.extend(["--system-prompt-snapshot", "off"].map(OsString::from));
        args
    }
}

/// A question about what was found on a website: no tools, and nothing is kept of it.
pub struct AskArgs<'a> {
    pub model: &'a str,
    pub effort: &'a str,
    pub system_file: &'a Path,
}

impl AskArgs<'_> {
    pub fn list(&self) -> Vec<OsString> {
        let mut args: Vec<OsString> =
            ["-p", "--output-format", "stream-json", "--verbose", "--model", self.model].map(OsString::from).into();
        if self.model != FALLBACK_MODEL {
            args.extend(["--fallback-model", FALLBACK_MODEL].map(OsString::from));
        }
        args.extend(
            [
                "--effort", self.effort,
                "--no-session-persistence",
                "--permission-mode", "manual",
                "--permission-prompts", "none",
                "--restricted",
                "--tools", "",
                "--strict-mcp-config",
                "--system-prompt-file",
            ]
            .map(OsString::from),
        );
        args.push(self.system_file.into());
        args.extend(["--system-prompt-snapshot", "off"].map(OsString::from));
        args
    }
}

pub const FALLBACK_MODEL: &str = "sonnet";

/// `claude` with these arguments, without the API settings if the user chose that.
pub fn command(program: &Path, args: &[OsString], use_api_key: bool) -> Command {
    let mut cmd = Command::new(program);
    cmd.args(args).env("DISABLE_AUTOUPDATER", "1");
    if !use_api_key {
        for name in API_ENV {
            cmd.env_remove(name);
        }
    }
    cmd
}

// ---- the process and what it starts -----------------------------------------------

/// A child process together with everything it starts. Ending it, or dropping
/// it, ends all of them. On Windows so does Prep ending, however it ends.
struct Tree {
    child: Child,
    #[cfg(windows)]
    job: win::Job,
    #[cfg(unix)]
    reaped: bool,
}

impl Tree {
    fn spawn(cmd: &mut Command) -> io::Result<Self> {
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            let job = win::Job::new()?;
            // It starts stopped and runs on once it is in the job, so nothing
            // it starts can be outside.
            let mut child = cmd.creation_flags(win::CREATION_FLAGS).spawn()?;
            if let Err(e) = job.take_in(&child).and_then(|()| win::resume(child.id())) {
                let _ = child.kill();
                let _ = child.wait();
                return Err(e);
            }
            Ok(Self { child, job })
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            Ok(Self { child: cmd.process_group(0).spawn()?, reaped: false })
        }
    }

    /// Its exit code (-1 when it was killed), or None while it runs.
    fn finished(&mut self) -> io::Result<Option<i32>> {
        let status = self.child.try_wait()?;
        #[cfg(unix)]
        if status.is_some() {
            self.reaped = true;
        }
        Ok(status.map(|s| s.code().unwrap_or(-1)))
    }

    fn kill(&mut self) {
        #[cfg(windows)]
        self.job.end();
        // Once it is reaped, its number may be another program's.
        #[cfg(unix)]
        if !self.reaped {
            // SAFETY: a plain system call on the group spawn() made.
            unsafe { libc::killpg(self.child.id() as i32, libc::SIGKILL) };
            self.reaped = true;
        }
        let _ = self.child.wait();
    }
}

impl Drop for Tree {
    fn drop(&mut self) {
        self.kill();
    }
}

#[cfg(windows)]
mod win {
    use std::io;
    use std::mem::{size_of, zeroed};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::process::Child;
    use std::ptr::null;

    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD, THREADENTRY32,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
        TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::Threading::{
        OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED, THREAD_SUSPEND_RESUME,
    };

    pub const CREATION_FLAGS: u32 = CREATE_NO_WINDOW | CREATE_SUSPENDED;

    fn ok(result: i32) -> io::Result<()> {
        if result == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
    }

    /// Closing its handle (Windows does when Prep ends) ends what is in it.
    pub struct Job(OwnedHandle);

    impl Job {
        pub fn new() -> io::Result<Self> {
            // SAFETY: the handle is checked before it is owned, and `info` is
            // the struct this information class takes, with its size.
            unsafe {
                let handle = CreateJobObjectW(null(), null());
                if handle.is_null() {
                    return Err(io::Error::last_os_error());
                }
                let job = Self(OwnedHandle::from_raw_handle(handle));
                let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                ok(SetInformationJobObject(
                    handle,
                    JobObjectExtendedLimitInformation,
                    (&raw const info).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                ))?;
                Ok(job)
            }
        }

        pub fn take_in(&self, child: &Child) -> io::Result<()> {
            // SAFETY: both handles are open.
            ok(unsafe { AssignProcessToJobObject(self.0.as_raw_handle(), child.as_raw_handle()) })
        }

        pub fn end(&self) {
            // SAFETY: the handle is open.
            unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) };
        }
    }

    /// Let a process started with CREATE_SUSPENDED run. It has one thread.
    pub fn resume(pid: u32) -> io::Result<()> {
        // SAFETY: every handle is checked and closed, and `entry` has its size.
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0);
            if snapshot == INVALID_HANDLE_VALUE {
                return Err(io::Error::last_os_error());
            }
            let snapshot = OwnedHandle::from_raw_handle(snapshot);
            let mut entry: THREADENTRY32 = zeroed();
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            let mut more = Thread32First(snapshot.as_raw_handle(), &mut entry);
            while more != 0 {
                if entry.th32OwnerProcessID == pid {
                    let thread = OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID);
                    if thread.is_null() {
                        return Err(io::Error::last_os_error());
                    }
                    let before = ResumeThread(thread);
                    let failed = io::Error::last_os_error();
                    CloseHandle(thread);
                    return if before == u32::MAX { Err(failed) } else { Ok(()) };
                }
                more = Thread32Next(snapshot.as_raw_handle(), &mut entry);
            }
            Err(io::Error::other("the new process has no thread"))
        }
    }
}

// ---- running it ----------------------------------------------------------------

/// Why Prep ended a process itself.
#[derive(Debug, Clone, PartialEq)]
pub enum Stop {
    Cancelled,
    /// Nothing came for too long.
    Stalled,
    TimedOut,
    /// What it said is not what Prep started.
    Refused(String),
}

#[derive(Debug, Default, PartialEq)]
pub struct Ended {
    pub stop: Option<Stop>,
    pub code: Option<i32>,
    /// The start of what it wrote there.
    pub stderr: String,
}

pub struct Limits {
    pub stall: Duration,
    pub total: Duration,
    /// How long it may take to exit after its result.
    pub exit: Duration,
}

const TICK: Duration = Duration::from_millis(250);
/// The most one tick counts towards a limit. A computer that slept for hours
/// comes back with one very long tick, and that is not the run's fault.
const MAX_TICK: Duration = Duration::from_secs(5);
const MAX_STDERR: usize = 64 * 1024;

enum Out {
    Line(Vec<u8>),
    End,
}

/// Run `cmd` with `prompt` on stdin. Every line of stdout goes to `on_line`,
/// which says whether the run goes on: Ok(true) when that was its result, Err
/// to end it. `cancelled` is asked a few times a second.
pub fn run(
    mut cmd: Command,
    prompt: &str,
    limits: &Limits,
    cancelled: impl Fn() -> bool,
    mut on_line: impl FnMut(&[u8]) -> Result<bool, String>,
) -> io::Result<Ended> {
    let mut tree = Tree::spawn(&mut cmd)?;
    let stdin = tree.child.stdin.take();
    let prompt = prompt.to_owned();
    // On their own threads: a program that doesn't read its prompt, or fills
    // one pipe while we wait on the other, must not hang the run.
    thread::spawn(move || {
        if let Some(mut stdin) = stdin {
            let _ = stdin.write_all(prompt.as_bytes());
        }
    });
    let (send, lines) = mpsc::channel();
    let stdout = tree.child.stdout.take().expect("piped");
    thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            let mut line = Vec::new();
            match reader.read_until(b'\n', &mut line) {
                Ok(n) if n > 0 => {
                    if send.send(Out::Line(line)).is_err() {
                        return;
                    }
                }
                _ => break,
            }
        }
        let _ = send.send(Out::End);
    });
    let (send_err, errors) = mpsc::channel();
    let stderr = tree.child.stderr.take().expect("piped");
    thread::spawn(move || {
        let mut stderr = stderr;
        let mut kept = Vec::new();
        let _ = (&mut stderr).take(MAX_STDERR as u64).read_to_end(&mut kept);
        let _ = send_err.send(String::from_utf8_lossy(&kept).into_owned());
        // The rest is thrown away, but read: a full pipe would block it.
        let _ = io::copy(&mut stderr, &mut io::sink());
    });

    let mut ended = Ended::default();
    let (mut quiet, mut total, mut closing) = (Duration::ZERO, Duration::ZERO, Duration::ZERO);
    let mut has_result = false;
    let mut open = true;
    let mut tick = Instant::now();
    loop {
        let got = if open {
            lines.recv_timeout(TICK)
        } else {
            thread::sleep(TICK);
            Err(RecvTimeoutError::Timeout)
        };
        let passed = tick.elapsed().min(MAX_TICK);
        tick = Instant::now();
        quiet += passed;
        total += passed;
        match got {
            Ok(Out::Line(line)) => {
                quiet = Duration::ZERO;
                match on_line(&line) {
                    Ok(result) => has_result |= result,
                    Err(why) => ended.stop = Some(Stop::Refused(why)),
                }
            }
            Ok(Out::End) | Err(RecvTimeoutError::Disconnected) => open = false,
            Err(RecvTimeoutError::Timeout) => {}
        }
        if ended.stop.is_none() && !has_result {
            if cancelled() {
                ended.stop = Some(Stop::Cancelled);
            } else if quiet > limits.stall {
                ended.stop = Some(Stop::Stalled);
            } else if total > limits.total {
                ended.stop = Some(Stop::TimedOut);
            }
        }
        if ended.stop.is_some() {
            break;
        }
        if let Some(code) = tree.finished()? {
            ended.code = Some(code);
            // Something it started may still hold the pipe open; what it
            // wrote before it ended is all that counts.
            if !open {
                break;
            }
        }
        // Done, or gone: the rest has to follow soon.
        if has_result || ended.code.is_some() || !open {
            closing += passed;
            if closing > limits.exit {
                break;
            }
        }
    }
    tree.kill();
    ended.stderr = errors.recv_timeout(Duration::from_secs(2)).unwrap_or_default();
    Ok(ended)
}

pub struct Short {
    pub stdout: String,
    pub code: Option<i32>,
    pub stderr: String,
}

/// Run something that answers soon, like `--version`.
pub fn run_short(cmd: Command, stdin: &str, limit: Duration) -> Result<Short, String> {
    let mut stdout = Vec::new();
    let limits = Limits { stall: limit, total: limit, exit: Duration::from_secs(5) };
    let ended = run(cmd, stdin, &limits, || false, |line| {
        stdout.extend_from_slice(line);
        if stdout.len() > 4 * 1024 * 1024 { Err("too much output".into()) } else { Ok(false) }
    })
    .map_err(|e| e.to_string())?;
    match ended.stop {
        Some(Stop::Refused(why)) => Err(why),
        Some(_) => Err("it did not answer".into()),
        None => Ok(Short {
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            code: ended.code,
            stderr: ended.stderr,
        }),
    }
}

// ---- what a run needs on disk --------------------------------------------------

/// Put the format rules where a `--restricted` run can read them
/// (docs/RUNNER.md §2). The pack's folder can come from anywhere, so neither
/// `work` nor the file may be a link that leads the copy out of it.
pub fn copy_formats(plugin: &Path, pack: &Path) -> Result<(), String> {
    let failed = |e: io::Error| format!("Could not write to this pack's folder: {e}");
    let rules = fs::read(plugin.join(FORMATS)).map_err(|_| "Prep's skill is missing. Install Prep again.")?;
    for name in ["work", "out"] {
        let folder = pack.join(name);
        match fs::symlink_metadata(&folder) {
            Ok(meta) if meta.file_type().is_dir() => {}
            Ok(_) => return Err(format!("\"{name}\" in this pack's folder is not a plain folder.")),
            Err(_) => fs::create_dir(&folder).map_err(failed)?,
        }
    }
    let target = pack.join("work").join("formats.md");
    if fs::symlink_metadata(&target).is_ok() {
        fs::remove_file(&target).map_err(failed)?;
    }
    File::options()
        .write(true)
        .create_new(true)
        .open(&target)
        .and_then(|mut f| f.write_all(&rules))
        .map_err(failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use uuid::Uuid;

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            // A space and an umlaut, as a user's folder may have.
            let dir = std::env::temp_dir().join(format!("prep claude ü {}", Uuid::new_v4()));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn soon() -> Limits {
        Limits { stall: Duration::from_secs(20), total: Duration::from_secs(20), exit: Duration::from_secs(2) }
    }

    #[test]
    fn only_claude_codes_own_version_answer_counts() {
        assert_eq!(parse_version("2.1.332 (Claude Code)\r\n"), Some((2, 1, 332)));
        assert_eq!(parse_version("2.1.332"), None);
        assert_eq!(parse_version("git version 2.50.1"), None);
        assert_eq!(parse_version("2.1 (Claude Code)"), None);
        assert_eq!(parse_version(""), None);
    }

    #[test]
    fn it_is_looked_for_in_the_documented_order() {
        let root = std::env::temp_dir();
        let path = std::env::join_paths([root.join("bin"), PathBuf::from("relative")]).unwrap();
        let found = places(Some(&root.join("me")), Some(&root.join("appdata")), Some(&path));
        assert!(found[0].starts_with(root.join("me").join(".local")));
        assert!(found.iter().any(|p| p.starts_with(root.join("bin"))));
        assert!(found.iter().all(|p| p.is_absolute() || p.starts_with("/")), "{found:?}");
        if cfg!(windows) {
            assert!(found.last().unwrap().ends_with("npm/claude.cmd"));
        }
    }

    #[test]
    fn a_chosen_program_that_is_gone_is_not_replaced() {
        assert_eq!(find(Some("/no/such/claude")), None);
        let status = status(Some("/no/such/claude"), None);
        assert!(!status.usable && status.problem.unwrap().contains("chosen"));
    }

    #[test]
    fn the_arguments_are_the_documented_ones() {
        let args = |model, session| {
            RunArgs {
                model,
                effort: "high",
                session,
                pack_id: "p-1",
                plugin: Path::new("/plug in"),
                system_file: Path::new("/s.txt"),
            }
            .list()
            .into_iter()
            .map(|a| a.into_string().unwrap())
            .collect::<Vec<_>>()
        };
        let expect = "-p|--output-format|stream-json|--verbose|--model|opus|--fallback-model|sonnet|--effort|high|\
            --session-id|s|--name|Prep p-1|--permission-mode|acceptEdits|--permission-prompts|none|--restricted|\
            --tools|Read,Write,Edit,Glob,Grep,Skill,TaskCreate,TaskUpdate|--strict-mcp-config|--plugin-dir|/plug in|\
            --append-system-prompt-file|/s.txt|--system-prompt-snapshot|off";
        assert_eq!(args("opus", Session::New("s")).join("|"), expect);
        let resumed = args("sonnet", Session::Resume("s")).join("|");
        assert!(resumed.contains("|--resume|s|") && !resumed.contains("--session-id"));
        assert!(!resumed.contains("--fallback-model"));
    }

    #[test]
    fn a_chat_can_only_read() {
        let args = |model, session| {
            ChatArgs { model, effort: "medium", session, chat_id: "c-1", system_file: Path::new("/s.txt") }
                .list()
                .into_iter()
                .map(|a| a.into_string().unwrap())
                .collect::<Vec<_>>()
                .join("|")
        };
        assert_eq!(
            args("opus", Session::New("s")),
            "-p|--output-format|stream-json|--verbose|--include-partial-messages|--model|opus|--fallback-model|sonnet|\
             --effort|medium|--session-id|s|--name|Prep chat c-1|--permission-mode|manual|--permission-prompts|none|\
             --restricted|--tools|Read,Glob,Grep|--strict-mcp-config|--system-prompt-file|/s.txt|\
             --system-prompt-snapshot|off"
        );
        let resumed = args("sonnet", Session::Resume("s"));
        assert!(resumed.contains("|--resume|s|") && !resumed.contains("--fallback-model"));
    }

    #[test]
    fn api_settings_are_taken_out_unless_wanted() {
        let removed = |use_api_key| {
            let cmd = command(Path::new("claude"), &[], use_api_key);
            cmd.get_envs().filter(|(_, v)| v.is_none()).map(|(k, _)| k.to_owned()).collect::<Vec<_>>()
        };
        let mut names: Vec<OsString> = API_ENV.iter().map(OsString::from).collect();
        names.sort();
        assert_eq!(removed(false), names);
        assert!(removed(true).is_empty());
    }

    #[test]
    fn prep_never_chooses_how_to_sign_in() {
        let key = ["ANTHROPIC_API_KEY"];
        assert!(use_env(None, &key).unwrap_err().contains("ANTHROPIC_API_KEY"));
        assert_eq!(use_env(None, &[]), Ok(true));
        for choice in [true, false] {
            assert_eq!(use_env(Some(choice), &key), Ok(choice));
        }
    }

    #[test]
    fn another_server_counts_only_when_claude_gets_it() {
        let url = Some(OsStr::new("http://localhost:11434"));
        assert!(other_server(true, url));
        assert!(!other_server(false, url));
        assert!(!other_server(true, Some(OsStr::new(""))) && !other_server(true, None));
    }

    #[test]
    fn the_format_rules_are_copied_fresh() {
        let t = Temp::new();
        let plugin = Path::new(env!("CARGO_MANIFEST_DIR")).join("../resources/prep-plugin");
        let target = t.0.join("work").join("formats.md");
        copy_formats(&plugin, &t.0).unwrap();
        fs::write(&target, "changed by a run").unwrap();
        copy_formats(&plugin, &t.0).unwrap();
        assert_eq!(fs::read(&target).unwrap(), fs::read(plugin.join(FORMATS)).unwrap());
        assert!(t.0.join("out").is_dir());
        assert!(copy_formats(&t.0, &t.0).unwrap_err().contains("skill"));
        fs::remove_dir_all(t.0.join("work")).unwrap();
        fs::write(t.0.join("work"), "a file").unwrap();
        assert!(copy_formats(&plugin, &t.0).is_err());
    }

    #[cfg(windows)]
    fn script(dir: &Path, body: &str) -> PathBuf {
        // cmd.exe reads a script in the console's code page: ASCII only.
        let file = dir.join("claude.cmd");
        fs::write(&file, format!("@echo off\r\n{}\r\n", body.replace('\n', "\r\n"))).unwrap();
        file
    }

    #[cfg(unix)]
    fn script(dir: &Path, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let file = dir.join("claude");
        fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        file
    }

    #[test]
    fn a_script_gets_its_prompt_whole_and_its_lines_come_back() {
        let t = Temp::new();
        // Copies stdin to a file, then answers.
        let body = if cfg!(windows) {
            "findstr \"^\" > got.txt\necho one\necho \"%~2\"\necho oops 1>&2\nexit /b 3"
        } else {
            "cat > got.txt\necho one\necho \"\\\"$2\\\"\"\necho oops >&2\nexit 3"
        };
        let program = script(&t.0, body);
        let args = ["-p".into(), OsString::from("a b&c%PATH%")];
        let mut cmd = command(&program, &args, false);
        cmd.current_dir(&t.0);
        let prompt = "Zeile \"eins\" & %PATH% ^ ü\nzwei\n";
        let mut lines = Vec::new();
        let ended = run(cmd, prompt, &soon(), || false, |l| {
            lines.push(String::from_utf8_lossy(l).trim().to_owned());
            Ok(false)
        })
        .unwrap();
        assert_eq!((ended.stop, ended.code), (None, Some(3)));
        assert_eq!(lines, ["one", "\"a b&c%PATH%\""]);
        assert_eq!(ended.stderr.trim(), "oops");
        assert_eq!(fs::read_to_string(t.0.join("got.txt")).unwrap().replace("\r\n", "\n"), prompt);
    }

    /// A script that starts another program, which would write `late.txt`
    /// after a few seconds.
    fn slow(dir: &Path) -> Command {
        let body = if cfg!(windows) {
            "echo started\ncmd /c \"ping -n 4 127.0.0.1 >nul & echo x> late.txt\""
        } else {
            "echo started\nsh -c 'sleep 3; echo x > late.txt'"
        };
        let mut cmd = command(&script(dir, body), &[], false);
        cmd.current_dir(dir);
        cmd
    }

    /// Nothing it started is left to write it.
    fn assert_all_ended(dir: &Path) {
        thread::sleep(Duration::from_secs(5));
        assert!(!dir.join("late.txt").exists());
    }

    #[test]
    fn left_alone_it_finishes() {
        // Or the tests below would pass whatever happened.
        let t = Temp::new();
        let ended = run(slow(&t.0), "", &soon(), || false, |_| Ok(false)).unwrap();
        assert_eq!((ended.stop, ended.code), (None, Some(0)));
        assert!(t.0.join("late.txt").exists());
    }

    #[test]
    fn cancelling_ends_what_it_started_too() {
        let t = Temp::new();
        let started = Cell::new(false);
        let ended = run(slow(&t.0), "", &soon(), || started.get(), |_| {
            started.set(true);
            Ok(false)
        })
        .unwrap();
        assert_eq!(ended.stop, Some(Stop::Cancelled));
        assert_all_ended(&t.0);
    }

    #[test]
    fn a_refused_run_is_ended() {
        let t = Temp::new();
        let ended = run(slow(&t.0), "", &soon(), || false, |_| Err("not ours".into())).unwrap();
        assert_eq!(ended.stop, Some(Stop::Refused("not ours".into())));
        assert_all_ended(&t.0);
    }

    #[test]
    fn a_silent_run_and_a_long_run_are_ended() {
        let t = Temp::new();
        let short = Duration::from_millis(1200);
        let limits = Limits { stall: short, ..soon() };
        assert_eq!(run(slow(&t.0), "", &limits, || false, |_| Ok(false)).unwrap().stop, Some(Stop::Stalled));
        let limits = Limits { total: short, ..soon() };
        assert_eq!(run(slow(&t.0), "", &limits, || false, |_| Ok(false)).unwrap().stop, Some(Stop::TimedOut));
        assert_all_ended(&t.0);
    }

    #[test]
    fn a_run_that_stays_after_its_result_is_ended_without_an_error() {
        let t = Temp::new();
        let limits = Limits { exit: Duration::from_millis(500), ..soon() };
        // Cancelling after the result changes nothing: the work is done.
        let has_result = Cell::new(false);
        let ended = run(slow(&t.0), "", &limits, || has_result.get(), |_| {
            has_result.set(true);
            Ok(true)
        })
        .unwrap();
        assert_eq!(ended.stop, None);
        assert_all_ended(&t.0);
    }

    #[test]
    fn a_program_that_is_not_there_is_an_error() {
        assert!(run_short(Command::new("/no/such/program"), "", Duration::from_secs(1)).is_err());
    }

    /// The real one on this computer: `cargo test -- --ignored real_claude`.
    /// Uses no tokens.
    #[test]
    #[ignore = "needs Claude Code installed"]
    fn real_claude_answers_its_status() {
        let status = status(None, None);
        assert!(status.usable, "{status:?}");
        println!("{} signed in: {:?} via {:?}", status.version.unwrap(), status.signed_in, status.auth_method);
    }
}
