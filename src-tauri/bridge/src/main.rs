//! The program the browser starts for Prep's extension. It checks who calls,
//! starts Prep when the extension asks for that, and passes frames on. It
//! writes nothing but frames to stdout, and no content anywhere.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::io;
use std::path::Path;
use std::process::{Command, ExitCode, Stdio};
use std::time::Duration;

use prep_bridge::{ipc, read_frame, write_frame, Config, Greeting, BRIDGE_VERSION, CONFIG_FILE};
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::time::{sleep, Instant};

/// How long Prep may take to start.
const START_LIMIT: Duration = Duration::from_secs(20);

fn main() -> ExitCode {
    ipc::keep_std_handles();
    let done = tokio::runtime::Builder::new_current_thread().enable_all().build().and_then(|runtime| {
        let done = runtime.block_on(run());
        // A read of stdin can't be cancelled, so don't wait for it.
        runtime.shutdown_background();
        done
    });
    match done {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            // Only its kind: the text could have a path in it.
            eprintln!("prep-bridge: {:?}", e.kind());
            ExitCode::FAILURE
        }
    }
}

async fn run() -> io::Result<()> {
    let (mut stdin, mut stdout) = (tokio::io::stdin(), tokio::io::stdout());
    let origin = std::env::args().nth(1).unwrap_or_default();

    // The first frame says whether Prep may be started.
    let Some(first) = read_frame(&mut stdin).await? else { return Ok(()) };
    let request: Value = serde_json::from_slice(&first).unwrap_or_default();
    let Ok(config) = Config::read(&std::env::current_exe()?.with_file_name(CONFIG_FILE)) else {
        return refuse(&mut stdout, &request, "internal").await;
    };
    if config.caller(&origin).is_none() {
        return refuse(&mut stdout, &request, "wrong_origin").await;
    }
    let may_start = request["type"] == "hello" && request["start"] == true;
    let Some(prep) = reach(&config, may_start).await else {
        return refuse(&mut stdout, &request, "prep_unavailable").await;
    };

    let (mut from_prep, mut to_prep) = tokio::io::split(prep);
    let greeting = serde_json::to_vec(&Greeting { bridge: BRIDGE_VERSION, origin })?;
    write_frame(&mut to_prep, &greeting).await?;
    write_frame(&mut to_prep, &first).await?;
    // When one side is gone, the connection is over.
    tokio::select! {
        done = pass_on(&mut stdin, &mut to_prep) => done,
        done = pass_on(&mut from_prep, &mut stdout) => done,
    }
}

async fn pass_on(from: &mut (impl AsyncRead + Unpin), to: &mut (impl AsyncWrite + Unpin)) -> io::Result<()> {
    while let Some(frame) = read_frame(from).await? {
        write_frame(to, &frame).await?;
    }
    Ok(())
}

async fn refuse(to: &mut (impl AsyncWrite + Unpin), request: &Value, code: &str) -> io::Result<()> {
    let id = request["id"].as_str().filter(|id| id.len() <= 36).unwrap_or_default();
    let answer = json!({ "v": 1, "id": id, "ok": false, "code": code });
    write_frame(to, answer.to_string().as_bytes()).await
}

/// A connection to Prep, which is started first if it has to be and may be.
async fn reach(config: &Config, may_start: bool) -> Option<impl AsyncRead + AsyncWrite + Unpin> {
    if let Ok(prep) = ipc::connect(&config.ipc).await {
        return Some(prep);
    }
    if !may_start || start(&config.app).is_err() {
        return None;
    }
    let until = Instant::now() + START_LIMIT;
    while Instant::now() < until {
        sleep(Duration::from_millis(250)).await;
        if let Ok(prep) = ipc::connect(&config.ipc).await {
            return Some(prep);
        }
    }
    None
}

/// Start Prep in the tray. It stays when the helper and the browser end.
fn start(app: &Path) -> io::Result<()> {
    let command = || {
        let mut command = Command::new(app);
        command.arg("--hidden").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        if let Some(dir) = app.parent() {
            command.current_dir(dir);
        }
        command
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::System::Threading::{CREATE_BREAKAWAY_FROM_JOB, DETACHED_PROCESS};
        // Out of the browser's job, if it has one and allows that.
        if command().creation_flags(DETACHED_PROCESS | CREATE_BREAKAWAY_FROM_JOB).spawn().is_ok() {
            return Ok(());
        }
        command().creation_flags(DETACHED_PROCESS).spawn().map(drop)
    }
    #[cfg(not(windows))]
    {
        use std::os::unix::process::CommandExt;
        command().process_group(0).spawn().map(drop)
    }
}
