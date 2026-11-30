//! The connection between the helper and Prep, for this user only: a named
//! pipe on Windows, a socket in a private folder elsewhere. No port is opened.
//! Each side checks that the other belongs to the same user.

use std::io;

#[cfg(unix)]
pub use unix::{connect, keep_std_handles, Listener};
#[cfg(windows)]
pub use windows::{connect, keep_std_handles, Listener};

fn refused() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "the other side belongs to another user")
}

#[cfg(windows)]
mod windows {
    use std::ffi::c_void;
    use std::io;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::ptr::null_mut;

    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::{LocalFree, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{GetTokenInformation, TokenUser, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER};
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
    use windows_sys::Win32::System::Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    /// A plain name only, so it can't be a pipe on another computer.
    fn pipe(name: &str) -> io::Result<String> {
        let plain = |b: u8| b.is_ascii_alphanumeric() || b == b'.' || b == b'-';
        if name.is_empty() || name.len() > 200 || !name.bytes().all(plain) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "wrong pipe name"));
        }
        Ok(format!(r"\\.\pipe\{name}"))
    }

    /// The user a process runs as, as text ("S-1-5-21-...").
    fn user_of(process: HANDLE) -> io::Result<String> {
        unsafe {
            let mut token: HANDLE = null_mut();
            if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
                return Err(io::Error::last_os_error());
            }
            let token = OwnedHandle::from_raw_handle(token);
            // The first call only says how much room it takes. u64, because a
            // TOKEN_USER starts with a pointer.
            let mut len = 0;
            GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut len);
            let mut buf = vec![0u64; (len as usize).div_ceil(8).max(2)];
            if GetTokenInformation(token.as_raw_handle(), TokenUser, buf.as_mut_ptr().cast(), len, &mut len) == 0 {
                return Err(io::Error::last_os_error());
            }
            let user = &*buf.as_ptr().cast::<TOKEN_USER>();
            let mut text: *mut u16 = null_mut();
            if ConvertSidToStringSidW(user.User.Sid, &mut text) == 0 {
                return Err(io::Error::last_os_error());
            }
            let mut chars = 0;
            while *text.add(chars) != 0 {
                chars += 1;
            }
            let sid = String::from_utf16_lossy(std::slice::from_raw_parts(text, chars));
            LocalFree(text.cast());
            Ok(sid)
        }
    }

    fn own_user() -> io::Result<String> {
        // A pseudo handle: there is nothing to close.
        user_of(unsafe { GetCurrentProcess() })
    }

    type PidOf = unsafe extern "system" fn(HANDLE, *mut u32) -> i32;

    fn check_peer(pipe: &impl AsRawHandle, pid_of: PidOf) -> io::Result<()> {
        let process = unsafe {
            let mut pid = 0;
            if pid_of(pipe.as_raw_handle(), &mut pid) == 0 {
                return Err(io::Error::last_os_error());
            }
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return Err(io::Error::last_os_error());
            }
            OwnedHandle::from_raw_handle(process)
        };
        if user_of(process.as_raw_handle())? == own_user()? {
            Ok(())
        } else {
            Err(super::refused())
        }
    }

    /// Who may open the pipe. Freed when dropped.
    struct Descriptor(*mut c_void);

    impl Descriptor {
        /// This user and nobody else; nothing is inherited.
        fn own_user_only() -> io::Result<Self> {
            let sddl: Vec<u16> = format!("D:P(A;;GA;;;{})", own_user()?).encode_utf16().chain([0]).collect();
            let mut found = null_mut();
            let made = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    sddl.as_ptr(),
                    SDDL_REVISION_1,
                    &mut found,
                    null_mut(),
                )
            };
            if made == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self(found))
        }
    }

    impl Drop for Descriptor {
        fn drop(&mut self) {
            unsafe { LocalFree(self.0) };
        }
    }

    fn create(name: &str, first: bool) -> io::Result<NamedPipeServer> {
        let descriptor = Descriptor::own_user_only()?;
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor.0,
            bInheritHandle: 0,
        };
        let mut options = ServerOptions::new();
        // As the first, it fails when someone else already has this name.
        options.first_pipe_instance(first).reject_remote_clients(true).max_instances(16);
        unsafe { options.create_with_security_attributes_raw(name, (&mut attributes as *mut SECURITY_ATTRIBUTES).cast()) }
    }

    pub struct Listener {
        name: String,
        next: NamedPipeServer,
    }

    impl Listener {
        pub fn bind(name: &str) -> io::Result<Self> {
            let name = pipe(name)?;
            let next = create(&name, true)?;
            Ok(Self { name, next })
        }

        /// The next connection from this user. An error is only about that one.
        pub async fn accept(&mut self) -> io::Result<NamedPipeServer> {
            self.next.connect().await?;
            // One is always waiting, so nobody else can take the name.
            let connected = std::mem::replace(&mut self.next, create(&self.name, false)?);
            check_peer(&connected, GetNamedPipeClientProcessId)?;
            Ok(connected)
        }
    }

    pub async fn connect(name: &str) -> io::Result<NamedPipeClient> {
        // tokio lets the other side identify this user, but not act as them.
        let client = ClientOptions::new().open(pipe(name)?)?;
        check_peer(&client, GetNamedPipeServerProcessId)?;
        Ok(client)
    }

    /// Keep the browser's pipes out of programs started from here: Prep would
    /// hold them open after the helper has ended.
    pub fn keep_std_handles() {
        for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            unsafe {
                let handle = GetStdHandle(which);
                if !handle.is_null() {
                    SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
                }
            }
        }
    }
}

#[cfg(unix)]
mod unix {
    use std::fs;
    use std::io;
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
    use std::path::{Path, PathBuf};

    use tokio::net::{UnixListener, UnixStream};

    fn own_user() -> u32 {
        unsafe { libc::geteuid() }
    }

    fn check_peer(stream: &UnixStream) -> io::Result<()> {
        if stream.peer_cred()?.uid() == own_user() {
            Ok(())
        } else {
            Err(super::refused())
        }
    }

    /// The name is the socket's whole path. Its folder is this user's alone.
    pub struct Listener {
        socket: UnixListener,
        path: PathBuf,
    }

    impl Listener {
        pub fn bind(name: &str) -> io::Result<Self> {
            let path = Path::new(name);
            let wrong = || io::Error::new(io::ErrorKind::InvalidInput, "wrong socket path");
            let dir = path.parent().filter(|_| path.is_absolute()).ok_or_else(wrong)?;
            fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
            let meta = fs::symlink_metadata(dir)?;
            if !meta.is_dir() || meta.uid() != own_user() {
                return Err(super::refused());
            }
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
            // A live one answers; one left by a crash does not.
            if std::os::unix::net::UnixStream::connect(path).is_ok() {
                return Err(io::ErrorKind::AddrInUse.into());
            }
            let _ = fs::remove_file(path);
            Ok(Self { socket: UnixListener::bind(path)?, path: path.into() })
        }

        /// The next connection from this user. An error is only about that one.
        pub async fn accept(&mut self) -> io::Result<UnixStream> {
            let (stream, _) = self.socket.accept().await?;
            check_peer(&stream)?;
            Ok(stream)
        }
    }

    impl Drop for Listener {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.path);
        }
    }

    pub async fn connect(name: &str) -> io::Result<UnixStream> {
        let stream = UnixStream::connect(name).await?;
        check_peer(&stream)?;
        Ok(stream)
    }

    /// Only needed on Windows: here a started program gets new ones.
    pub fn keep_std_handles() {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{read_frame, write_frame, MAX_FRAME};

    fn name() -> String {
        let id = uuid::Uuid::new_v4().simple().to_string();
        if cfg!(windows) {
            format!("com.gaggi32.prep.test-{id}")
        } else {
            std::env::temp_dir().join(&id[..8]).join("s").display().to_string()
        }
    }

    #[tokio::test]
    async fn both_sides_can_write_at_once_and_others_can_follow() {
        let name = name();
        let mut listener = Listener::bind(&name).unwrap();
        assert!(Listener::bind(&name).is_err(), "the name is taken");
        // There, finding that out takes a connection, which is gone by now. It
        // comes first, before the ones this test makes. Prep ignores it.
        if cfg!(unix) {
            let _ = listener.accept().await;
        }
        let big = vec![b'x'; MAX_FRAME];
        for _ in 0..3 {
            let (server, client) = tokio::join!(listener.accept(), connect(&name));
            let (mut server_in, mut server_out) = tokio::io::split(server.unwrap());
            let (mut client_in, mut client_out) = tokio::io::split(client.unwrap());
            // More than any buffer holds, in both directions.
            let (a, b, c, d) = tokio::join!(
                write_frame(&mut server_out, &big),
                write_frame(&mut client_out, &big),
                read_frame(&mut server_in),
                read_frame(&mut client_in)
            );
            a.unwrap();
            b.unwrap();
            assert_eq!(c.unwrap().unwrap(), big);
            assert_eq!(d.unwrap().unwrap(), big);
        }
    }

    #[tokio::test]
    async fn nobody_there_is_an_error() {
        assert!(connect(&name()).await.is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn only_a_plain_pipe_name_is_taken() {
        for bad in ["", r"..\x", r"\\server\pipe\x", "a/b"] {
            assert!(connect(bad).await.is_err() && Listener::bind(bad).is_err(), "{bad}");
        }
    }
}
