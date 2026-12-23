use reqwest::Url;
use std::{fs, path::Path};

const PREFIX: &str = "bac-dashboard-";

pub(crate) fn reserved(label: &str) -> bool {
    label.starts_with(PREFIX)
}

pub(super) fn blocked(window: &str, webview: &str) -> bool {
    reserved(window) || reserved(webview)
}

pub(super) fn label(next: u64) -> String {
    format!("{PREFIX}{next}")
}

pub(super) fn last_window<'a>(
    destroyed: &str,
    mut remaining: impl Iterator<Item = &'a String>,
) -> bool {
    !reserved(destroyed) && !remaining.any(|id| id != destroyed && !reserved(id))
}

pub(super) fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    meta.is_symlink()
}

pub(super) fn entry(root: &Path, path: &Path) -> Option<Url> {
    let folder = root.join("browser-handoffs");
    let stem = path.file_name()?.to_str()?.strip_suffix(".html")?;
    if stem.len() != 32
        || !stem
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    for dir in [root, &folder] {
        let meta = fs::symlink_metadata(dir).ok()?;
        if !meta.is_dir() || linked(&meta) {
            return None;
        }
    }
    // The running central may have reached the same directory through another ancestor.
    if fs::canonicalize(path.parent()?).ok()? != fs::canonicalize(&folder).ok()? {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || linked(&meta) {
        return None;
    }
    Url::from_file_path(path).ok()
}

// Keep the file and port confined to this window. A denied navigation never advances it.
pub(super) enum Navigation {
    File(Url),
    Handoff,
    Dashboard(u16),
}

impl Navigation {
    pub(super) fn allow(&mut self, url: &Url) -> bool {
        if let Self::File(entry) = self {
            if url.scheme() != "file" || url.query().is_some() || url.fragment().is_some() {
                return false;
            }
            let (Ok(path), Ok(expected)) = (url.to_file_path(), entry.to_file_path()) else {
                return false;
            };
            if path != expected {
                return false;
            }
            *self = Self::Handoff;
            return true;
        }
        let Some(port) = url.port().filter(|p| *p != 0) else {
            return false;
        };
        if url.scheme() != "http"
            || url.host_str() != Some("127.0.0.1")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return false;
        }
        match self {
            Self::Handoff
                if url.path() == "/api/v1/browser-handoff"
                    && url.query().is_none()
                    && url.fragment().is_none() =>
            {
                *self = Self::Dashboard(port);
                true
            }
            Self::Dashboard(expected) => *expected == port && url.path() == "/dashboard/",
            _ => false,
        }
    }
}
