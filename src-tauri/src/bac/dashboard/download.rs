//! The Dashboard's downloads: accepted only from the signed-in Dashboard,
//! written into a directory of their own and then moved under a safe, unused
//! name into the person's Downloads folder without replacing anything.
use super::window::Navigation;
use std::{
    ffi::OsStr,
    fs::{self, File},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

// Bytes of UTF-8: every common filesystem accepts a name of this length.
const NAME_LIMIT: usize = 200;
const EXTENSION_LIMIT: usize = 20;
const FALLBACK: &str = "download";
// Windows refuses these in a file name, and a colon names a data stream there.
const RESERVED: [char; 9] = ['/', '\\', ':', '*', '?', '"', '<', '>', '|'];
// Windows opens a device instead of a file for these stems, whatever the extension.
const DEVICES: [&str; 22] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];
// Enough for every realistic repeat; a full directory refuses the download.
const ATTEMPTS: u32 = 10_000;

/// The suggested name without a directory part, separators, control
/// characters or leading dots, never a Windows device name, at most
/// [`NAME_LIMIT`] bytes, never empty.
pub(super) fn safe_name(suggested: &str) -> String {
    let last = suggested.rsplit(['/', '\\']).next().unwrap_or_default();
    let cleaned: String = last
        .chars()
        .filter(|c| !c.is_control())
        .map(|c| if RESERVED.contains(&c) { '_' } else { c })
        .collect();
    let trimmed = cleaned
        .trim_start_matches(|c: char| c == '.' || c.is_whitespace())
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace());
    let device = trimmed.split('.').next().unwrap_or_default().trim_end();
    let named = if DEVICES.iter().any(|d| d.eq_ignore_ascii_case(device)) {
        format!("_{trimmed}")
    } else {
        trimmed.to_owned()
    };
    let (stem, extension) = split(&named);
    if stem.is_empty() {
        return FALLBACK.into();
    }
    fit(stem, "", extension)
}

fn split(name: &str) -> (&str, &str) {
    match name.rsplit_once('.') {
        Some((stem, extension))
            if !stem.is_empty()
                && !extension.is_empty()
                && extension.chars().count() <= EXTENSION_LIMIT =>
        {
            (stem, extension)
        }
        _ => (name, ""),
    }
}

fn fit(stem: &str, suffix: &str, extension: &str) -> String {
    let dot = usize::from(!extension.is_empty());
    let room = NAME_LIMIT - suffix.len() - dot - extension.len();
    // Cut at a character boundary.
    let end = stem
        .char_indices()
        .map(|(at, c)| at + c.len_utf8())
        .take_while(|end| *end <= room)
        .last()
        .unwrap_or(0);
    let mut name = format!("{}{suffix}", stem[..end].trim_end());
    if !extension.is_empty() {
        name.push('.');
        name.push_str(extension);
    }
    name
}

/// The person's Downloads folder: the one the platform names, or else
/// `Downloads` in the home directory. Linux names one only when
/// `user-dirs.dirs` has `XDG_DOWNLOAD_DIR`, which minimal installations lack.
/// A missing folder is created when a download is delivered.
pub(super) fn folder(platform: Option<PathBuf>, home: Option<PathBuf>) -> Option<PathBuf> {
    platform.or_else(|| home.map(|home| home.join("Downloads")))
}

/// Creates a new directory below `staging` that nothing else has used,
/// readable only by the person on Unix.
fn stage(staging: &Path) -> io::Result<PathBuf> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.recursive(true).create(staging)?;
    builder.recursive(false);
    for _ in 0..ATTEMPTS {
        let dir = staging.join(format!("{:032x}", rand::random::<u128>()));
        match builder.create(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    Err(io::ErrorKind::AlreadyExists.into())
}

/// Moves the staged file into `dir` under `name.ext`, `name (1).ext`, … and
/// never replaces anything: `link` makes the new name, and where it cannot,
/// a new file is created and filled with a copy.
fn deliver(
    staged: &Path,
    dir: &Path,
    link: impl Fn(&Path, &Path) -> io::Result<()>,
) -> io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    let name = staged.file_name().unwrap_or_default().to_string_lossy();
    let (stem, extension) = split(&name);
    for attempt in 0..ATTEMPTS {
        let suffix = match attempt {
            0 => String::new(),
            n => format!(" ({n})"),
        };
        let candidate = dir.join(fit(stem, &suffix, extension));
        let made = match link(staged, &candidate) {
            Err(e) if e.kind() != io::ErrorKind::AlreadyExists => copy_new(staged, &candidate),
            linked => linked,
        };
        match made {
            Ok(()) => return Ok(candidate),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    Err(io::ErrorKind::AlreadyExists.into())
}

fn copy_new(staged: &Path, candidate: &Path) -> io::Result<()> {
    let mut source = File::open(staged)?;
    let mut target = File::options()
        .write(true)
        .create_new(true)
        .open(candidate)?;
    let copied = io::copy(&mut source, &mut target)
        .and_then(|_| target.flush())
        .and_then(|_| target.sync_all());
    if copied.is_err() {
        drop(target);
        // Created by this call a moment ago.
        let _ = fs::remove_file(candidate);
    }
    copied
}

pub(super) enum Request {
    Refused,
    Save(PathBuf),
    Failed(String),
    /// No Downloads folder is known.
    NoFolder(String),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Done {
    Saved(PathBuf),
    Failed(String),
    NoFolder(String),
}

struct Pending {
    address: String,
    stage: PathBuf,
    file: PathBuf,
    folder: PathBuf,
}

/// The downloads one Dashboard window has started and not yet finished.
pub(super) struct Downloads {
    staging: Option<PathBuf>,
    pending: Mutex<Vec<Pending>>,
}

impl Downloads {
    /// `staging` is where this program creates a directory for each
    /// download, inside its own data directory.
    pub(super) fn new(staging: Option<PathBuf>) -> Self {
        Self {
            staging,
            pending: Mutex::default(),
        }
    }

    /// Decides a download request. `dir` is the person's Downloads folder
    /// (see [`folder`]), when one is known. An accepted download is written
    /// into a new directory of its own.
    pub(super) fn request(
        &self,
        navigation: &Mutex<Navigation>,
        address: &str,
        suggested: Option<&OsStr>,
        dir: Option<PathBuf>,
    ) -> Request {
        if !navigation.lock().is_ok_and(|nav| nav.download(address)) {
            return Request::Refused;
        }
        let name = safe_name(&suggested.unwrap_or_default().to_string_lossy());
        let Some(folder) = dir else {
            return Request::NoFolder(name);
        };
        let Some(staging) = self.staging.as_deref() else {
            return Request::Failed(name);
        };
        let Ok(mut pending) = self.pending.lock() else {
            return Request::Failed(name);
        };
        let Ok(stage) = stage(staging) else {
            return Request::Failed(name);
        };
        let file = stage.join(&name);
        pending.push(Pending {
            address: address.to_owned(),
            stage,
            file: file.clone(),
            folder,
        });
        Request::Save(file)
    }

    /// Reports how an accepted download ended. Other downloads are not this
    /// window's.
    pub(super) fn finish(&self, address: &str, success: bool) -> Option<Done> {
        self.finish_with(address, success, |from, to| fs::hard_link(from, to))
    }

    /// [`Self::finish`] with the way a second name is made for a file. A
    /// failed download never created anything in the Downloads folder, and
    /// the staging directory is removed in every outcome.
    pub(super) fn finish_with(
        &self,
        address: &str,
        success: bool,
        link: impl Fn(&Path, &Path) -> io::Result<()>,
    ) -> Option<Done> {
        let entry = {
            let mut pending = self.pending.lock().ok()?;
            let index = pending.iter().position(|p| p.address == address)?;
            pending.remove(index)
        };
        let written = fs::symlink_metadata(&entry.file).is_ok_and(|meta| meta.is_file());
        let delivered = (success && written)
            .then(|| deliver(&entry.file, &entry.folder, link).ok())
            .flatten();
        let _ = fs::remove_dir_all(&entry.stage);
        Some(match delivered {
            Some(path) => Done::Saved(path),
            None => Done::Failed(file_name(&entry.file).into_owned()),
        })
    }
}

impl Drop for Downloads {
    // A closed window cancels its downloads; their directories are this program's.
    fn drop(&mut self) {
        let pending = match self.pending.get_mut() {
            Ok(pending) => pending,
            Err(poisoned) => poisoned.into_inner(),
        };
        for entry in pending.drain(..) {
            let _ = fs::remove_dir_all(&entry.stage);
        }
    }
}

impl Done {
    /// The text that tells the person how the download ended, in
    /// Traditional Chinese when the app is set to it and in English otherwise.
    pub(super) fn notice(&self, language: Option<&str>) -> String {
        let chinese = language == Some("zh-TW");
        match (self, chinese) {
            (Self::Saved(path), false) => format!(
                "Saved “{}” in your Downloads folder.\n{}",
                file_name(path),
                path.display()
            ),
            (Self::Saved(path), true) => format!(
                "已將「{}」儲存到「下載」資料夾。\n{}",
                file_name(path),
                path.display()
            ),
            (Self::Failed(name), false) => {
                format!("The download of “{name}” failed. No file was saved.")
            }
            (Self::Failed(name), true) => format!("「{name}」下載失敗，沒有儲存任何檔案。"),
            (Self::NoFolder(name), false) => {
                format!("No Downloads folder could be found, so “{name}” was not saved.")
            }
            (Self::NoFolder(name), true) => {
                format!("找不到「下載」資料夾，因此沒有儲存「{name}」。")
            }
        }
    }

    pub(super) fn failed(&self) -> bool {
        !matches!(self, Self::Saved(_))
    }
}

fn file_name(path: &Path) -> std::borrow::Cow<'_, str> {
    path.file_name().unwrap_or_default().to_string_lossy()
}
