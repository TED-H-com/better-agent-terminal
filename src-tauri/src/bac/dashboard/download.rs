//! The Dashboard's downloads: accepted only from the signed-in Dashboard and
//! saved under a safe, unused name in the person's Downloads folder.
use super::window::Navigation;
use std::{
    ffi::OsStr,
    fs, io,
    path::{Path, PathBuf},
    sync::Mutex,
};

const NAME_LIMIT: usize = 200;
const EXTENSION_LIMIT: usize = 20;
const FALLBACK: &str = "download";
// Windows refuses these in a file name, and a colon names a data stream there.
const RESERVED: [char; 9] = ['/', '\\', ':', '*', '?', '"', '<', '>', '|'];
// Enough for every realistic repeat; a full directory refuses the download.
const ATTEMPTS: u32 = 10_000;

/// The suggested name without a directory part, separators, control
/// characters or leading dots, at most [`NAME_LIMIT`] characters, never empty.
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
    let (stem, extension) = split(trimmed);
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
    let room = NAME_LIMIT - suffix.chars().count() - dot - extension.chars().count();
    let stem: String = stem.chars().take(room).collect();
    let mut name = format!("{}{suffix}", stem.trim_end());
    if !extension.is_empty() {
        name.push('.');
        name.push_str(extension);
    }
    name
}

/// A path for `name` in `dir` that does not exist yet: `name.ext`, then
/// `name (1).ext`, `name (2).ext`, … The directory is created when missing.
pub(super) fn place(dir: &Path, name: &str) -> io::Result<PathBuf> {
    fs::create_dir_all(dir)?;
    let (stem, extension) = split(name);
    for attempt in 0..ATTEMPTS {
        let suffix = match attempt {
            0 => String::new(),
            n => format!(" ({n})"),
        };
        let path = dir.join(fit(stem, &suffix, extension));
        // A dangling link also counts as taken.
        match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(path),
            Err(e) => return Err(e),
            Ok(_) => {}
        }
    }
    Err(io::ErrorKind::AlreadyExists.into())
}

pub(super) enum Request {
    Refused,
    Save(PathBuf),
    Failed(String),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Done {
    Saved(PathBuf),
    Failed(String),
}

/// The downloads one Dashboard window has started and not yet finished.
#[derive(Default)]
pub(super) struct Downloads {
    pending: Mutex<Vec<(String, PathBuf)>>,
}

impl Downloads {
    /// Decides a download request. `dir` is the person's Downloads folder,
    /// when the platform knows one.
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
        let Some(path) = dir.and_then(|dir| place(&dir, &name).ok()) else {
            return Request::Failed(name);
        };
        let Ok(mut pending) = self.pending.lock() else {
            return Request::Failed(name);
        };
        pending.push((address.to_owned(), path.clone()));
        Request::Save(path)
    }

    /// Reports how an accepted download ended. A failed download leaves no
    /// file behind. Other downloads are not this window's.
    pub(super) fn finish(&self, address: &str, success: bool) -> Option<Done> {
        let path = {
            let mut pending = self.pending.lock().ok()?;
            let index = pending.iter().position(|(a, _)| a == address)?;
            pending.remove(index).1
        };
        let saved = fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file());
        if success && saved {
            return Some(Done::Saved(path));
        }
        if saved {
            let _ = fs::remove_file(&path);
        }
        let name = path.file_name().unwrap_or_default().to_string_lossy();
        Some(Done::Failed(name.into_owned()))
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
        }
    }

    pub(super) fn failed(&self) -> bool {
        matches!(self, Self::Failed(_))
    }
}

fn file_name(path: &Path) -> std::borrow::Cow<'_, str> {
    path.file_name().unwrap_or_default().to_string_lossy()
}
