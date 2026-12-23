//! Only the chosen executable is kept. Reading a missing choice creates nothing.
use super::window::linked;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Choice {
    program: PathBuf,
}

fn safe(meta: &fs::Metadata) -> bool {
    if linked(meta) {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        extern "C" {
            fn geteuid() -> u32;
        }
        // SAFETY: geteuid takes no arguments and has no preconditions.
        meta.uid() == unsafe { geteuid() } && meta.mode() & 0o022 == 0
    }
    #[cfg(not(unix))]
    true
}

fn inspect(path: &Path, directory: bool) -> io::Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) if safe(&m) && (if directory { m.is_dir() } else { m.is_file() }) => Ok(true),
        Ok(_) => Err(io::ErrorKind::PermissionDenied.into()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

/// `<data>/bac`, the application's own folder: accepted, or made private first,
/// by the one rule in `bac_host_contracts::folder`.
#[cfg(unix)]
fn folder(dir: &Path) -> io::Result<bool> {
    bac_host_contracts::folder::settle(dir)
}

#[cfg(not(unix))]
fn folder(dir: &Path) -> io::Result<bool> {
    inspect(dir, true)
}

pub(super) fn load(data: &Path) -> io::Result<Option<PathBuf>> {
    let dir = data.join("bac");
    let path = dir.join("dashboard.json");
    if !folder(&dir)? || !inspect(&path, false)? {
        return Ok(None);
    }
    let file = fs::File::open(path)?;
    let meta = file.metadata()?;
    if !safe(&meta) || !meta.is_file() || meta.len() > 65536 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let choice: Choice = serde_json::from_reader(file.take(65537))?;
    if !choice.program.is_absolute() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Some(choice.program))
}

pub(super) fn save(data: &Path, program: PathBuf) -> io::Result<()> {
    let dir = data.join("bac");
    if !folder(&dir)? {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&dir)?;
    }
    let path = dir.join("dashboard.json");
    if !folder(&dir)? {
        return Err(io::ErrorKind::NotFound.into());
    }
    inspect(&path, false)?;
    let mut file = tempfile::NamedTempFile::new_in(&dir)?;
    serde_json::to_writer(&mut file, &Choice { program })?;
    file.flush()?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}
