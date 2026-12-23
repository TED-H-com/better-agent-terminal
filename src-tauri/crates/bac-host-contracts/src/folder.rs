//! The application's own folder in its data directory, `<data>/bac`.
//!
//! Files there decide which program the application starts and what it shares
//! with other programs, so only this account may write to the folder. Another
//! of the application's own writers may have created it with the account's
//! umask, which can leave it writable by the group. Such a folder is a real
//! directory of this account: it is made private here and then used. A link,
//! anything that is not a directory and a directory of another account are
//! refused and left exactly as they are.
#[cfg(unix)]
use std::{fs, io, path::Path};

/// Checks the folder at `path` and makes a loose one of this account private.
///
/// `Ok(false)` when nothing has the name, `Ok(true)` for the folder that may be
/// used, `PermissionDenied` for everything else. The folder is opened without
/// following a link and its mode is changed through that handle, so the change
/// reaches exactly the directory that was checked.
#[cfg(unix)]
pub fn settle(path: &Path) -> io::Result<bool> {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
    let refused = || io::Error::from(io::ErrorKind::PermissionDenied);
    let folder = match fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
    {
        Ok(folder) => folder,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(e) if matches!(e.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR)) => {
            return Err(refused())
        }
        Err(e) => return Err(e),
    };
    let meta = folder.metadata()?;
    // SAFETY: geteuid has no arguments or memory preconditions.
    if !meta.is_dir() || meta.uid() != unsafe { libc::geteuid() } {
        return Err(refused());
    }
    if meta.mode() & 0o022 == 0 {
        return Ok(true);
    }
    folder.set_permissions(fs::Permissions::from_mode(0o700))?;
    if folder.metadata()?.mode() & 0o022 == 0 {
        Ok(true)
    } else {
        Err(refused())
    }
}

#[cfg(all(test, unix))]
#[path = "folder_tests.rs"]
mod tests;
