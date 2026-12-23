//! Shares the running server's connection with the Connector on this computer
//! through two private files in `<application data>/bac/`:
//!
//! - `local-host.json`: `{"schema":1,"url":"wss://127.0.0.1:<port>","fingerprint":"<64 hex>"}`
//! - `local-host.token`: the server's current connection token.
//!
//! The descriptor exists exactly while the person allows the sharing. Only the
//! Dashboard dialog creates it; the server's start and token rotation refresh
//! the files only while it exists. Every fact comes from the running server's
//! connection; the server's own token and certificate files are never read.
//!
//! Only Unix systems share: elsewhere nothing is written, refreshed or shown as
//! shared (see `unavailable`).
use crate::host_context::HostContext;
use crate::remote_server::{RemoteConnectionInfo, RustRemoteServerState};
use serde::Serialize;
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

const DIRECTORY: &str = "bac";
const DESCRIPTOR: &str = "local-host.json";
const TOKEN: &str = "local-host.token";
// The reader's limit for either file (the token may add one line feed).
const LIMIT: u64 = 4097;
// Publishing reads the connection again after writing; a start or rotation in
// between makes it write once more.
const ATTEMPTS: usize = 3;

// Serializes every change of the two files. A token rotation takes it while it
// holds the server's lock, so nothing here takes the server's lock while
// holding this one.
static FILES: Mutex<()> = Mutex::new(());

/// What the Dashboard dialog shows about the sharing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Sharing {
    /// No descriptor: nothing is shared.
    #[default]
    Off,
    /// The files describe the running server.
    Shared,
    /// The descriptor exists and the server is not running.
    ServerStopped,
    /// The server does not listen on this computer's loopback address.
    NotLoopback,
    /// The files cannot be written, read or do not match the running server.
    Failed,
    /// Sharing is not available on this system.
    Unsupported,
}

#[derive(Serialize)]
struct Descriptor<'a> {
    schema: u8,
    url: &'a str,
    fingerprint: &'a str,
}

/// The contract's form of the server's pin: `AA:BB:…` (32 pairs of upper-case
/// hexadecimal digits) becomes the 64 digits without separators.
pub(crate) fn pin(fingerprint: &str) -> Option<String> {
    let pairs: Vec<&str> = fingerprint.split(':').collect();
    let valid = pairs.len() == 32
        && pairs.iter().all(|pair| {
            pair.len() == 2
                && pair
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'A'..=b'F').contains(&b))
        });
    valid.then(|| pairs.concat())
}

/// Bound only to `127.0.0.1` or to every interface: the server answers on the
/// loopback address. Any other address, such as a Tailscale one, does not.
fn loopback(bound_host: &str) -> bool {
    matches!(bound_host, "127.0.0.1" | "0.0.0.0")
}

/// The state to report instead of the files' one where sharing is not
/// available. The files must be readable by the person alone, and only Unix
/// modes make them so here. On Windows they would inherit the data
/// directory's access list, which the Connector's reader refuses and which may
/// let other accounts read the token. So outside Unix nothing is written or
/// refreshed and the dialog says that sharing is not available; files that
/// exist can still be removed.
fn unavailable(unix: bool) -> Option<Sharing> {
    (!unix).then_some(Sharing::Unsupported)
}

/// 8 to 4096 printable ASCII characters without whitespace.
fn token_bytes(token: &str) -> Option<&[u8]> {
    let bytes = token.as_bytes();
    let printable = bytes.iter().all(|b| (b'!'..=b'~').contains(b));
    ((8..=4096).contains(&bytes.len()) && printable).then_some(bytes)
}

fn descriptor_bytes(info: &RemoteConnectionInfo) -> Option<Vec<u8>> {
    if info.port == 0 || !loopback(&info.bound_host) {
        return None;
    }
    let url = format!("wss://127.0.0.1:{}", info.port);
    let fingerprint = pin(&info.fingerprint)?;
    serde_json::to_vec(&Descriptor {
        schema: 1,
        url: &url,
        fingerprint: &fingerprint,
    })
    .ok()
}

#[cfg(unix)]
fn owned(meta: &fs::Metadata, group_or_other: u32) -> bool {
    use std::os::unix::fs::MetadataExt;
    extern "C" {
        fn geteuid() -> u32;
    }
    // SAFETY: geteuid takes no arguments and has no preconditions.
    meta.uid() == unsafe { geteuid() } && meta.mode() & group_or_other == 0
}

#[cfg(not(unix))]
fn owned(_meta: &fs::Metadata, _group_or_other: u32) -> bool {
    true
}

/// `<data>/bac`, the application's own folder: accepted, or made private first,
/// by the one rule in `bac_host_contracts::folder`, and created readable only by
/// the person when `create` allows it.
fn directory(data: &Path, create: bool) -> io::Result<Option<PathBuf>> {
    let dir = data.join(DIRECTORY);
    if usable(&dir)? {
        return Ok(Some(dir));
    }
    if !create {
        return Ok(None);
    }
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(&dir)?;
    Ok(Some(dir))
}

#[cfg(unix)]
fn usable(dir: &Path) -> io::Result<bool> {
    bac_host_contracts::folder::settle(dir)
}

#[cfg(not(unix))]
fn usable(dir: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(dir) {
        Ok(meta) if meta.file_type().is_dir() => Ok(true),
        Ok(_) => Err(io::ErrorKind::PermissionDenied.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// Whether anything has the descriptor's name, a link or a directory included.
/// Only the existence of the descriptor makes the files worth looking at.
fn exists(dir: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(dir.join(DESCRIPTOR)) {
        Ok(_) => Ok(true),
        Err(e)
            if matches!(
                e.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory
            ) =>
        {
            Ok(false)
        }
        Err(e) => Err(e),
    }
}

/// Nothing or a regular file has this name; a link or a directory is refused.
fn replaceable(path: &Path) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.file_type().is_file() => Err(io::ErrorKind::InvalidInput.into()),
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Both names can be replaced, so that a refusal writes neither file.
fn both_replaceable(dir: &Path) -> io::Result<()> {
    replaceable(&dir.join(DESCRIPTOR))?;
    replaceable(&dir.join(TOKEN))
}

/// Replaces `dir/name` atomically: a new file, created exclusively beside it and
/// readable only by the person, is written, flushed and renamed over it. A
/// link or a directory under that name is refused and never followed.
fn replace(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    let target = dir.join(name);
    replaceable(&target)?;
    let mut builder = tempfile::Builder::new();
    builder.prefix(".local-host-").suffix(".tmp");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o600));
    }
    let mut file = builder.tempfile_in(dir)?;
    file.write_all(bytes)?;
    file.flush()?;
    file.as_file().sync_all()?;
    file.persist(&target).map_err(|e| e.error)?;
    #[cfg(unix)]
    if let Ok(parent) = fs::File::open(dir) {
        let _ = parent.sync_all();
    }
    Ok(())
}

/// Removes `dir/name` when it exists. A link is removed itself; a directory is
/// refused.
fn remove_entry(dir: &Path, name: &str) -> io::Result<()> {
    let path = dir.join(name);
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.file_type().is_dir() => Err(io::ErrorKind::InvalidInput.into()),
        Ok(_) => fs::remove_file(path),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// The bytes of one of the two files, when it is a private regular file of
/// this account within the reader's limit.
fn read(dir: &Path, name: &str) -> io::Result<Vec<u8>> {
    let path = dir.join(name);
    let meta = fs::symlink_metadata(&path)?;
    #[cfg(unix)]
    let single = {
        use std::os::unix::fs::MetadataExt;
        meta.nlink() == 1
    };
    #[cfg(not(unix))]
    let single = true;
    if !meta.file_type().is_file() || !owned(&meta, 0o077) || !single || meta.len() > LIMIT {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(LIMIT + 1)
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

fn files() -> std::sync::MutexGuard<'static, ()> {
    FILES.lock().unwrap_or_else(|e| e.into_inner())
}

/// What the dialog shows, from the files and the running server's connection.
#[cfg_attr(not(any(feature = "desktop", test)), allow(dead_code))]
pub(crate) fn state(data: &Path, info: Option<&RemoteConnectionInfo>) -> Sharing {
    if let Some(sharing) = unavailable(cfg!(unix)) {
        return sharing;
    }
    match exists(&data.join(DIRECTORY)) {
        Ok(false) => return Sharing::Off,
        Ok(true) => {}
        Err(_) => return Sharing::Failed,
    }
    let Ok(Some(dir)) = directory(data, false) else {
        return Sharing::Failed;
    };
    let Some(info) = info else {
        return Sharing::ServerStopped;
    };
    if !loopback(&info.bound_host) {
        return Sharing::NotLoopback;
    }
    let (Some(token), Some(descriptor)) = (token_bytes(&info.token), descriptor_bytes(info)) else {
        return Sharing::Failed;
    };
    let current = read(&dir, DESCRIPTOR).is_ok_and(|bytes| bytes == descriptor)
        && read(&dir, TOKEN).is_ok_and(|bytes| bytes == token);
    if current {
        Sharing::Shared
    } else {
        Sharing::Failed
    }
}

/// Writes both files for the running server, the token first. Only the
/// person's confirmation in the Dashboard dialog calls this.
#[cfg_attr(not(any(feature = "desktop", test)), allow(dead_code))]
pub(crate) fn publish(
    data: &Path,
    connection: impl Fn() -> Option<RemoteConnectionInfo>,
) -> Sharing {
    if let Some(sharing) = unavailable(cfg!(unix)) {
        return sharing;
    }
    for _ in 0..ATTEMPTS {
        let Some(info) = connection() else {
            // Nothing to describe: keep what exists and report it.
            return match state(data, None) {
                Sharing::Off => Sharing::Failed,
                other => other,
            };
        };
        if !loopback(&info.bound_host) {
            return Sharing::NotLoopback;
        }
        let (Some(token), Some(descriptor)) = (token_bytes(&info.token), descriptor_bytes(&info))
        else {
            return Sharing::Failed;
        };
        let written = {
            let _files = files();
            directory(data, true).and_then(|dir| {
                let dir = dir.ok_or(io::ErrorKind::NotFound)?;
                both_replaceable(&dir)?;
                replace(&dir, TOKEN, token)?;
                replace(&dir, DESCRIPTOR, &descriptor)
            })
        };
        if written.is_err() {
            return Sharing::Failed;
        }
        let now = connection();
        if state(data, now.as_ref()) == Sharing::Shared {
            return Sharing::Shared;
        }
    }
    Sharing::Failed
}

/// Stops the sharing: the descriptor goes first, then the token file. Removing
/// what does not exist succeeds. The server and the settings are left alone.
/// This runs on every system, so files that exist can always be removed.
#[cfg_attr(not(any(feature = "desktop", test)), allow(dead_code))]
pub(crate) fn remove(data: &Path) -> Sharing {
    let _files = files();
    let dir = data.join(DIRECTORY);
    // Removing a name never follows it; only a directory that is not a real one is refused.
    let removed = match fs::symlink_metadata(&dir) {
        Ok(meta) if meta.file_type().is_dir() => {
            remove_entry(&dir, DESCRIPTOR).and_then(|_| remove_entry(&dir, TOKEN))
        }
        Ok(_) => Err(io::ErrorKind::InvalidInput.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    };
    match removed {
        Ok(()) => unavailable(cfg!(unix)).unwrap_or(Sharing::Off),
        Err(_) => Sharing::Failed,
    }
}

/// After a successful start, while the descriptor exists: the token file, then
/// the descriptor when the server listens on the loopback address. Otherwise
/// the descriptor is left as it is.
fn refresh_after_start(data: &Path, info: &RemoteConnectionInfo) -> io::Result<()> {
    if unavailable(cfg!(unix)).is_some() {
        return Ok(());
    }
    let _files = files();
    if !exists(&data.join(DIRECTORY))? {
        return Ok(());
    }
    let dir = directory(data, false)?.ok_or(io::ErrorKind::NotFound)?;
    both_replaceable(&dir)?;
    replace(
        &dir,
        TOKEN,
        token_bytes(&info.token).ok_or(io::ErrorKind::InvalidData)?,
    )?;
    if loopback(&info.bound_host) {
        let descriptor = descriptor_bytes(info).ok_or(io::ErrorKind::InvalidData)?;
        replace(&dir, DESCRIPTOR, &descriptor)?;
    }
    Ok(())
}

/// After a token rotation, while the descriptor exists: the token file only.
// The headless server never rotates its token.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
fn refresh_after_rotation(data: &Path, token: &str) -> io::Result<()> {
    if unavailable(cfg!(unix)).is_some() {
        return Ok(());
    }
    let _files = files();
    if !exists(&data.join(DIRECTORY))? {
        return Ok(());
    }
    let dir = directory(data, false)?.ok_or(io::ErrorKind::NotFound)?;
    both_replaceable(&dir)?;
    replace(
        &dir,
        TOKEN,
        token_bytes(token).ok_or(io::ErrorKind::InvalidData)?,
    )
}

fn report(ctx: &HostContext, after: &str, error: &io::Error) {
    crate::commands::app::log_tauri(
        ctx,
        &format!(
            "[local-host] the shared connection was not refreshed after {after}: {:?}",
            error.kind()
        ),
    );
}

/// Hook after the server has started. Releases the server's lock, then reads
/// its connection. A failure is logged and never fails the start.
pub(crate) fn started<L>(server: &RustRemoteServerState, ctx: &HostContext, data: &Path, lock: L) {
    drop(lock);
    let Some(info) = server.connection_info() else {
        return;
    };
    if let Err(error) = refresh_after_start(data, &info) {
        report(ctx, "the start", &error);
    }
}

/// Hook after a token rotation, with the server's new token. The rotation
/// holds the server's lock, so the token comes from it rather than from a
/// second read of the connection. A failure is logged and never fails the
/// rotation.
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
pub(crate) fn rotated(ctx: &HostContext, data: &Path, token: &str) {
    if let Err(error) = refresh_after_rotation(data, token) {
        report(ctx, "a token rotation", &error);
    }
}

#[cfg(test)]
#[path = "local_host_tests.rs"]
mod tests;
