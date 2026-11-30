//! Stands in for Prep in tests/helper.rs. It listens where the bridge.json
//! beside it says and sends every frame back, until one says "stop".

use std::time::Duration;

use prep_bridge::{ipc, read_frame, write_frame, Config, CONFIG_FILE};

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let config = Config::read(&std::env::current_exe().unwrap().with_file_name(CONFIG_FILE)).unwrap();
    assert_eq!(std::env::args().skip(1).collect::<Vec<_>>(), ["--hidden"]);
    // If a test fails, it must not stay for ever.
    let _ = tokio::time::timeout(Duration::from_secs(30), serve(&config.ipc)).await;
}

async fn serve(name: &str) {
    let mut listener = ipc::Listener::bind(name).unwrap();
    loop {
        let Ok(mut helper) = listener.accept().await else { continue };
        while let Ok(Some(frame)) = read_frame(&mut helper).await {
            let stop = frame == b"\"stop\"";
            let sent = write_frame(&mut helper, &frame).await;
            if stop {
                // Closing a pipe throws away what wasn't read yet.
                tokio::time::sleep(Duration::from_millis(300)).await;
                return;
            }
            if sent.is_err() {
                break;
            }
        }
    }
}
