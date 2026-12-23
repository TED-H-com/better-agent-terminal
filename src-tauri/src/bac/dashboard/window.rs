use reqwest::Url;
use std::{fs, path::Path, sync::Mutex};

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

// Longer addresses are refused rather than handed to another program.
const ADDRESS_LIMIT: usize = 2048;

impl Navigation {
    /// The port of the central's Dashboard once sign-in has finished.
    fn central(&self) -> Option<u16> {
        match self {
            Self::Dashboard(port) => Some(*port),
            _ => None,
        }
    }

    /// The address a new-window request may hand to the system's default
    /// handler: a web page on another origin, after sign-in.
    pub(super) fn external(&self, address: &str) -> Option<Url> {
        let port = self.central()?;
        if address.chars().count() > ADDRESS_LIMIT {
            return None;
        }
        let url = Url::parse(address).ok()?;
        let own = at_central(&url, port);
        let accepted = matches!(url.scheme(), "https" | "http")
            && url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.as_str().len() <= ADDRESS_LIMIT
            && !own;
        accepted.then_some(url)
    }

    /// Whether the page may download `address`: after sign-in, an object URL
    /// the page created or an `http` address of the central's own origin.
    pub(super) fn download(&self, address: &str) -> bool {
        let Some(port) = self.central() else {
            return false;
        };
        let Ok(url) = Url::parse(address) else {
            return false;
        };
        let inner = match url.scheme() {
            "blob" => Url::parse(url.path()).ok(),
            "http" => Some(url),
            _ => None,
        };
        inner.is_some_and(|url| {
            url.scheme() == "http"
                && url.username().is_empty()
                && url.password().is_none()
                && at_central(&url, port)
        })
    }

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
        // WebKitGTK asks to navigate to the object URL of a download before it
        // starts the download. The page created that content itself.
        if url.scheme() == "blob" {
            return self.download(url.as_str());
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

fn at_central(url: &Url, port: u16) -> bool {
    url.origin().ascii_serialization() == format!("http://127.0.0.1:{port}")
}

/// A request of the window itself to navigate. Whether it is allowed follows
/// [`Navigation::allow`]; a refused address that may leave the Dashboard is
/// handed to `open` once, and the window stays where it is.
pub(super) fn follow(navigation: &Mutex<Navigation>, url: &Url, open: impl FnOnce(String)) -> bool {
    let (allowed, target) = match navigation.lock() {
        Ok(mut nav) => {
            let allowed = nav.allow(url);
            (
                allowed,
                (!allowed).then(|| nav.external(url.as_str())).flatten(),
            )
        }
        Err(_) => (false, None),
    };
    if let Some(url) = target {
        open(url.into());
    }
    allowed
}

/// A page's request for a new window. It never gets one; an address that may
/// leave the Dashboard is handed to `open` once.
pub(super) fn leave(navigation: &Mutex<Navigation>, address: &str, open: impl FnOnce(String)) {
    let target = navigation.lock().ok().and_then(|nav| nav.external(address));
    if let Some(url) = target {
        open(url.into());
    }
}
