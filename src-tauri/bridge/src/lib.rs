//! What Prep and its helper for the browser share: the frames of native
//! messaging, who may call, and the local connection between the two
//! (docs/EXTENSION.md). Nothing here knows what the messages mean.

pub mod ipc;

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// The browsers' limit for a message to the extension. Prep keeps to it both ways.
pub const MAX_FRAME: usize = 1024 * 1024;
/// In the helper's first frame to Prep, so the two can differ in version.
pub const BRIDGE_VERSION: u32 = 1;
/// Beside the helper's program. Only Prep writes it.
pub const CONFIG_FILE: &str = "bridge.json";
const MAX_CONFIG: u64 = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Prep's program, to start when it is closed.
    pub app: PathBuf,
    /// Where Prep listens: see [`ipc`].
    pub ipc: String,
    /// The ids of the extensions that may call, exactly.
    pub extensions: Vec<String>,
}

impl Config {
    pub fn read(path: &Path) -> io::Result<Self> {
        let bad = || io::Error::new(io::ErrorKind::InvalidData, "wrong configuration");
        if std::fs::metadata(path)?.len() > MAX_CONFIG {
            return Err(bad());
        }
        let config: Self = serde_json::from_slice(&std::fs::read(path)?).map_err(|_| bad())?;
        if !config.app.is_absolute() || !config.extensions.iter().all(|id| is_extension_id(id)) {
            return Err(bad());
        }
        Ok(config)
    }

    /// The caller's id, when it is one of ours.
    pub fn caller<'a>(&self, origin: &'a str) -> Option<&'a str> {
        extension_id(origin).filter(|id| self.extensions.iter().any(|ours| ours == id))
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Greeting {
    pub bridge: u32,
    pub origin: String,
}

/// Chromium's ids: 32 letters from a to p.
pub fn is_extension_id(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| (b'a'..=b'p').contains(&b))
}

/// The id in "chrome-extension://<id>/", and in nothing else.
pub fn extension_id(origin: &str) -> Option<&str> {
    origin.strip_prefix("chrome-extension://")?.strip_suffix('/').filter(|id| is_extension_id(id))
}

/// The next frame, or None when the other side is done. Its stated length is
/// checked before any room is made for it.
pub async fn read_frame(from: &mut (impl AsyncRead + Unpin)) -> io::Result<Option<Vec<u8>>> {
    let mut len = [0u8; 4];
    // Nothing at all is a proper end. A part of a length is not.
    if from.read(&mut len[..1]).await? == 0 {
        return Ok(None);
    }
    from.read_exact(&mut len[1..]).await?;
    let len = u32::from_ne_bytes(len) as usize;
    if len == 0 || len > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "wrong frame size"));
    }
    let mut frame = vec![0; len];
    from.read_exact(&mut frame).await?;
    Ok(Some(frame))
}

pub async fn write_frame(to: &mut (impl AsyncWrite + Unpin), frame: &[u8]) -> io::Result<()> {
    if frame.is_empty() || frame.len() > MAX_FRAME {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "wrong frame size"));
    }
    to.write_all(&(frame.len() as u32).to_ne_bytes()).await?;
    to.write_all(frame).await?;
    to.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "abcdefghijklmnopabcdefghijklmnop";

    #[tokio::test]
    async fn frames_go_through_whole_and_wrong_ones_are_refused() {
        let mut out = Vec::new();
        write_frame(&mut out, "ü\r\n".as_bytes()).await.unwrap();
        write_frame(&mut out, &vec![b'x'; MAX_FRAME]).await.unwrap();
        let mut from = &out[..];
        assert_eq!(read_frame(&mut from).await.unwrap().unwrap(), "ü\r\n".as_bytes());
        assert_eq!(read_frame(&mut from).await.unwrap().unwrap().len(), MAX_FRAME);
        assert!(read_frame(&mut from).await.unwrap().is_none());

        assert!(write_frame(&mut Vec::new(), b"").await.is_err());
        assert!(write_frame(&mut Vec::new(), &vec![0; MAX_FRAME + 1]).await.is_err());
        for bad in [&u32::MAX.to_ne_bytes()[..], &0u32.to_ne_bytes()[..], &[1, 0], &[5, 0, 0, 0, b'x']] {
            assert!(read_frame(&mut &bad[..]).await.is_err(), "{bad:?}");
        }
    }

    #[test]
    fn only_the_exact_extensions_may_call() {
        let config = Config { app: "x".into(), ipc: "x".into(), extensions: vec![ID.into()] };
        assert_eq!(config.caller(&format!("chrome-extension://{ID}/")), Some(ID));
        for origin in [
            String::new(),
            ID.into(),
            format!("chrome-extension://{ID}"),
            format!("chrome-extension://{ID}/x"),
            format!("chrome-extension://{ID}//"),
            format!("https://{ID}/"),
            format!("chrome-extension://{}/", ID.to_uppercase()),
            format!("chrome-extension://{}/", "a".repeat(32)),
            "chrome-extension://*/".into(),
        ] {
            assert_eq!(config.caller(&origin), None, "{origin}");
        }
    }
}
